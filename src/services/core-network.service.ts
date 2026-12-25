import { Result, ok, err } from '../utils/result';
import type { UpdateCoreNetworkDto } from '../domain/core-network/core-network.repository';
import { CoreNetworkRepositoryPg } from '../infrastructure/db/core-network.repository.pg';
import { MacroAssetRepositoryPg } from '../infrastructure/db/macro-asset.repository.pg';
import { prisma } from '../infrastructure/db/prisma.client';
import { logger } from '../utils/logger';
import { Prisma, type CoreNetwork, type CoreNetworkType } from '@prisma/client';

const networkRepo = new CoreNetworkRepositoryPg();

type AllocationError = 'PARENT_NOT_FOUND' | 'EXCEEDS_LIMIT' | 'INVALID_PARENT';
type CreateNodeError = AllocationError | 'MACRO_ASSET_NOT_FOUND';
type UpdateNodeError = CreateNodeError | 'NOT_FOUND' | 'BELOW_CHILD_ALLOCATION';
type TransactionError = 'CONFLICT' | 'DB_ERROR';

export class CoreNetworkService {
  /**
   * Returns all routing tree nodes for a user.
   */
  static async listNetwork(userId: string): Promise<Result<CoreNetwork[], 'DB_ERROR'>> {
    try {
      logger.info(`Executing listNetwork service for userId: ${userId}`);
      const nodes = await networkRepo.findByUserId(userId);
      return ok(nodes);
    } catch (error) {
      logger.error(`listNetwork service DB_ERROR for userId ${userId}:`, error);
      return err('DB_ERROR');
    }
  }

  private static async withAllocationTransaction<E>(
    operation: (network: CoreNetworkRepositoryPg, assets: MacroAssetRepositoryPg) => Promise<Result<CoreNetwork, E>>,
  ): Promise<Result<CoreNetwork, E | TransactionError>> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await prisma.$transaction(
          (tx) => operation(new CoreNetworkRepositoryPg(tx), new MacroAssetRepositoryPg(tx)),
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2034') {
          logger.error('Core Network allocation transaction failed:', error);
          return err('DB_ERROR');
        }
      }
    }
    return err('CONFLICT');
  }

  /**
   * Validates if a new percentage allocation is valid for the given tree level.
   * - Root Nodes (parentId == null): Total percentages <= 100
   * - Child Nodes: Total percentages <= parent's percentage
   */
  private static async validatePercentageConstraint(
    network: CoreNetworkRepositoryPg,
    userId: string,
    parentId: string | null,
    requestedPercentage: number,
    excludeNodeId?: string,
  ): Promise<Result<void, AllocationError>> {
    const parent = parentId === null ? null : await network.findById(parentId);
    if (parentId !== null && (!parent || parent.userId !== userId)) {
      return err('PARENT_NOT_FOUND');
    }

    if (parent && excludeNodeId !== undefined) {
      const visited = new Set([excludeNodeId]);
      let ancestor: CoreNetwork | null = parent;
      while (ancestor) {
        if (ancestor.userId !== userId || visited.has(ancestor.id)) {
          return err('INVALID_PARENT');
        }
        visited.add(ancestor.id);
        ancestor = ancestor.parentId === null ? null : await network.findById(ancestor.parentId);
      }
    }

    const siblings = parent
      ? await network.findByParentId(parent.id)
      : await network.findRootNodes(userId);
    const currentSum = siblings.reduce(
      (sum, node) => sum + (node.id === excludeNodeId ? 0 : node.percentage),
      0,
    );
    if (currentSum + requestedPercentage > (parent?.percentage ?? 100)) {
      return err('EXCEEDS_LIMIT');
    }

    return ok(undefined);
  }

  /**
   * Adds a new CoreNetwork routing node for a user.
   */
  static async addNode(
    userId: string,
    data: {
      macroAssetId: string;
      parentId?: string | null;
      name: string;
      description?: string;
      percentage: number;
      type?: CoreNetworkType | null;
    },
  ): Promise<Result<CoreNetwork, CreateNodeError | TransactionError>> {
    const parentId = data.parentId ?? null;
    return this.withAllocationTransaction<CreateNodeError>(async (network, assets) => {
      const asset = await assets.findById(data.macroAssetId);
      if (!asset || asset.userId !== userId) {
        return err('MACRO_ASSET_NOT_FOUND');
      }

      const validationResult = await this.validatePercentageConstraint(
        network,
        userId,
        parentId,
        data.percentage,
      );

      if (!validationResult.ok) {
        return err(validationResult.error);
      }

      const node = await network.create({
        userId,
        macroAssetId: data.macroAssetId,
        parentId,
        name: data.name,
        description: data.description ?? null,
        percentage: data.percentage,
        type: data.type ?? null,
      });

      return ok(node);
    });
  }

  /**
   * Updates an existing CoreNetwork node.
   */
  static async updateNode(
    userId: string,
    nodeId: string,
    data: {
      macroAssetId?: string;
      parentId?: string | null;
      name?: string;
      description?: string;
      percentage?: number;
      type?: CoreNetworkType | null;
    },
  ): Promise<Result<CoreNetwork, UpdateNodeError | TransactionError>> {
    return this.withAllocationTransaction<UpdateNodeError>(async (network, assets) => {
      const existing = await network.findById(nodeId);
      if (!existing || existing.userId !== userId) {
        return err('NOT_FOUND');
      }

      const { macroAssetId, parentId, percentage, name, description, type } = data;
      if (macroAssetId !== undefined && macroAssetId !== existing.macroAssetId) {
        const asset = await assets.findById(macroAssetId);
        if (!asset || asset.userId !== userId) {
          return err('MACRO_ASSET_NOT_FOUND');
        }
      }

      const destination = parentId === undefined ? existing.parentId : parentId;
      const allocation = percentage ?? existing.percentage;
      if (destination !== existing.parentId || allocation !== existing.percentage) {
        const validationResult = await this.validatePercentageConstraint(
          network,
          userId,
          destination,
          allocation,
          nodeId,
        );
        if (!validationResult.ok) {
          return err(validationResult.error);
        }
      }

      if (allocation < existing.percentage) {
        const children = await network.findByParentId(nodeId);
        const allocatedToChildren = children.reduce((sum, child) => sum + child.percentage, 0);
        if (allocation < allocatedToChildren) {
          return err('BELOW_CHILD_ALLOCATION');
        }
      }

      const changes: UpdateCoreNetworkDto = {};
      if (macroAssetId !== undefined) changes.macroAssetId = macroAssetId;
      if (parentId !== undefined) changes.parentId = parentId;
      if (percentage !== undefined) changes.percentage = percentage;
      if (name !== undefined) changes.name = name;
      if (description !== undefined) changes.description = description;
      if (type !== undefined) changes.type = type;

      return ok(await network.update(nodeId, changes));
    });
  }

  /**
   * Deletes a CoreNetwork node (Cascade delete will remove its children automatically).
   */
  static async deleteNode(
    userId: string,
    nodeId: string,
  ): Promise<Result<boolean, 'NOT_FOUND' | 'DB_ERROR'>> {
    try {
      logger.info(`Executing deleteNode service for userId: ${userId}, nodeId: ${nodeId}`);
      const existing = await networkRepo.findById(nodeId);
      if (!existing || existing.userId !== userId) {
        return err('NOT_FOUND');
      }

      await networkRepo.delete(nodeId);
      logger.info(`deleteNode service completed successfully for userId: ${userId}, nodeId: ${nodeId}`);
      return ok(true);
    } catch (error) {
      logger.error(`deleteNode service DB_ERROR for userId ${userId}, nodeId ${nodeId}:`, error);
      return err('DB_ERROR');
    }
  }
}
