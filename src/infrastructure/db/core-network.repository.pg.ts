import type { CoreNetwork, Prisma } from '@prisma/client';
import { BaseRepositoryPg } from './base.repository.pg';
import { prisma } from './prisma.client';
import { ICoreNetworkRepository, CreateCoreNetworkDto, UpdateCoreNetworkDto } from '../../domain/core-network/core-network.repository';

/**
 * Prisma-backed implementation of the CoreNetwork repository.
 */
export class CoreNetworkRepositoryPg
  extends BaseRepositoryPg<CoreNetwork, CreateCoreNetworkDto, UpdateCoreNetworkDto>
  implements ICoreNetworkRepository
{
  constructor(private readonly client: Prisma.TransactionClient = prisma) {
    super('coreNetwork');
  }

  protected override getDelegate() {
    return this.client.coreNetwork;
  }

  async findByUserId(userId: string): Promise<CoreNetwork[]> {
    return this.client.coreNetwork.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async findByParentId(parentId: string): Promise<CoreNetwork[]> {
    return this.client.coreNetwork.findMany({
      where: { parentId },
      orderBy: { percentage: 'desc' },
    });
  }

  async findRootNodes(userId: string): Promise<CoreNetwork[]> {
    return this.client.coreNetwork.findMany({
      where: { userId, parentId: null },
      orderBy: { percentage: 'desc' },
    });
  }

  async updateBalance(nodeId: string, amount: number): Promise<CoreNetwork> {
    return this.client.coreNetwork.update({
      where: { id: nodeId },
      data: { balance: { increment: amount } },
    });
  }
}
