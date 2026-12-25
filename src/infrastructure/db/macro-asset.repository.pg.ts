import type { MacroAsset, Prisma } from '@prisma/client';
import { BaseRepositoryPg } from './base.repository.pg';
import { prisma } from './prisma.client';
import { IMacroAssetRepository, CreateMacroAssetDto, UpdateMacroAssetDto } from '../../domain/macro-asset/macro-asset.repository';

/**
 * Prisma-backed implementation of the MacroAsset repository.
 */
export class MacroAssetRepositoryPg
  extends BaseRepositoryPg<MacroAsset, CreateMacroAssetDto, UpdateMacroAssetDto>
  implements IMacroAssetRepository
{
  constructor(private readonly client: Prisma.TransactionClient = prisma) {
    super('macroAsset');
  }

  protected override getDelegate() {
    return this.client.macroAsset;
  }

  async findByUserId(userId: string): Promise<MacroAsset[]> {
    return this.client.macroAsset.findMany({
      where: { userId },
      orderBy: { bankName: 'asc' },
    });
  }

  async updateBalance(assetId: string, newBalance: number): Promise<MacroAsset> {
    return this.client.macroAsset.update({
      where: { id: assetId },
      data: { balance: newBalance },
    });
  }

  async incrementBalance(assetId: string, amount: number): Promise<MacroAsset> {
    return this.client.macroAsset.update({
      where: { id: assetId },
      data: { balance: { increment: amount } },
    });
  }
}
