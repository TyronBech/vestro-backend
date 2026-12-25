import { Prisma, type CoreNetwork } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../src/infrastructure/db/prisma.client';
import { CoreNetworkController } from '../src/presentation/controllers/core-network.controller';
import type { AuthenticatedRequest } from '../src/presentation/middleware/auth.middleware';
import { updateCoreNetworkSchema } from '../src/presentation/schemas/core-network.schema';
import { CoreNetworkService } from '../src/services/core-network.service';

jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn() },
}));

jest.mock('../src/infrastructure/db/prisma.client', () => ({
  prisma: {
    $transaction: jest.fn(),
    coreNetwork: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    macroAsset: { findUnique: jest.fn() },
  },
}));

const userId = 'user';
const bank = { id: 'bank', userId };
const otherBank = { id: 'other-bank', userId };
const foreignBank = { id: 'foreign-bank', userId: 'other-user' };
const salary = node('salary', null, 60);
const savings = node('savings', salary.id, 30);
const bills = node('bills', salary.id, 20);
const utilities = node('utilities', bills.id, 12);
const internet = node('internet', utilities.id, 5);
const foreignParent = { ...node('foreign-parent', null, 50), userId: 'other-user' };
const nodes = new Map<string, CoreNetwork>();

function node(id: string, parentId: string | null, percentage: number): CoreNetwork {
  return {
    id, userId, parentId, percentage, macroAssetId: bank.id, name: id,
    balance: 5000, description: null, type: null, createdAt: new Date(0), updatedAt: new Date(0),
  };
}

const db = prisma as unknown as {
  $transaction: jest.Mock;
  coreNetwork: { findUnique: jest.Mock; findMany: jest.Mock; create: jest.Mock; update: jest.Mock };
  macroAsset: { findUnique: jest.Mock };
};

beforeEach(() => {
  jest.resetAllMocks();
  nodes.clear();
  for (const entry of [salary, savings, bills, utilities, internet, foreignParent]) {
    nodes.set(entry.id, { ...entry });
  }
  db.$transaction.mockImplementation((operation) => operation({
    coreNetwork: db.coreNetwork,
    macroAsset: db.macroAsset,
  }));
  db.coreNetwork.findUnique.mockImplementation(({ where }) => nodes.get(where.id) ?? null);
  db.coreNetwork.findMany.mockImplementation(({ where }) =>
    [...nodes.values()].filter((entry) =>
      (where.userId === undefined || entry.userId === where.userId) &&
      (where.parentId === undefined || entry.parentId === where.parentId),
    ),
  );
  db.coreNetwork.create.mockImplementation(({ data }) => {
    const created = { ...node('created', data.parentId, data.percentage), ...data };
    nodes.set(created.id, created);
    return created;
  });
  db.coreNetwork.update.mockImplementation(({ where, data }) => {
    const updated = { ...nodes.get(where.id), ...data };
    nodes.set(where.id, updated as CoreNetwork);
    return updated;
  });
  db.macroAsset.findUnique.mockImplementation(({ where }) =>
    [bank, otherBank, foreignBank].find((asset) => asset.id === where.id) ?? null,
  );
});

test('validates both update fields and allows a null parent for a root move', () => {
  const id = 'b950af3c-aa9f-4f7e-8c33-e85f4ab34584';
  const body = { macroAssetId: id, parentId: null };
  expect(updateCoreNetworkSchema.parse({ params: { id }, body }).body).toEqual(body);
  expect(updateCoreNetworkSchema.safeParse({ params: { id }, body: { parentId: '' } }).success).toBe(false);
  expect(updateCoreNetworkSchema.safeParse({ params: { id }, body: { macroAssetId: null } }).success).toBe(false);
});

test('moves Bills under Savings in place and keeps the child and transaction references', async () => {
  const cashFlow = { id: 'cash-flow', coreNetworkId: bills.id, amount: 5000 };
  const sweep = { id: 'sweep', coreNetworkId: bills.id, targetVault: 'Original bank' };
  const result = await CoreNetworkService.updateNode(userId, bills.id, {
    parentId: savings.id, macroAssetId: otherBank.id,
  });

  expect(result).toEqual({ ok: true, value: { ...bills, parentId: savings.id, macroAssetId: otherBank.id } });
  expect(nodes.get(utilities.id)).toEqual(utilities);
  expect(nodes.get(internet.id)).toEqual(internet);
  expect(nodes.get(savings.id)).toEqual(savings);
  expect(nodes.get(cashFlow.coreNetworkId)?.id).toBe(bills.id);
  expect(nodes.get(sweep.coreNetworkId)?.id).toBe(bills.id);
  expect(db.coreNetwork.update).toHaveBeenCalledTimes(1);
  expect(db.coreNetwork.create).not.toHaveBeenCalled();
  expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });

  await expect(CoreNetworkService.updateNode(userId, bills.id, { parentId: salary.id }))
    .resolves.toMatchObject({ ok: true, value: { parentId: salary.id, macroAssetId: otherBank.id } });
  expect(nodes.get(utilities.id)?.parentId).toBe(bills.id);
});

test('changes the bank independently and can explicitly promote a node to a root', async () => {
  await expect(CoreNetworkService.updateNode(userId, bills.id, { macroAssetId: otherBank.id }))
    .resolves.toMatchObject({ ok: true, value: { parentId: salary.id, macroAssetId: otherBank.id } });
  await expect(CoreNetworkService.updateNode(userId, bills.id, { parentId: null }))
    .resolves.toMatchObject({ ok: true, value: { parentId: null, macroAssetId: otherBank.id } });
  expect(nodes.get(utilities.id)?.parentId).toBe(bills.id);
});

test.each([
  [{ parentId: bills.id }, 'INVALID_PARENT'],
  [{ parentId: internet.id }, 'INVALID_PARENT'],
  [{ parentId: foreignParent.id }, 'PARENT_NOT_FOUND'],
  [{ parentId: 'missing' }, 'PARENT_NOT_FOUND'],
  [{ macroAssetId: foreignBank.id }, 'MACRO_ASSET_NOT_FOUND'],
  [{ macroAssetId: 'missing' }, 'MACRO_ASSET_NOT_FOUND'],
  [{ percentage: 10 }, 'BELOW_CHILD_ALLOCATION'],
] as const)('rejects %j with %s before writing', async (data, error) => {
  await expect(CoreNetworkService.updateNode(userId, bills.id, data)).resolves.toEqual({ ok: false, error });
  expect(db.coreNetwork.update).not.toHaveBeenCalled();
});

test('validates the destination even when the moved node keeps its percentage', async () => {
  const recipient = node('recipient', savings.id, 15);
  nodes.set(recipient.id, recipient);
  await expect(CoreNetworkService.updateNode(userId, bills.id, { parentId: savings.id }))
    .resolves.toEqual({ ok: false, error: 'EXCEEDS_LIMIT' });
  expect(db.coreNetwork.update).not.toHaveBeenCalled();
});

const conflict = new Prisma.PrismaClientKnownRequestError('write conflict', {
  code: 'P2034', clientVersion: 'test',
});

test('rechecks capacity after a competing allocation commits', async () => {
  db.$transaction.mockImplementationOnce(async () => {
    nodes.set('new-recipient', node('new-recipient', savings.id, 15));
    throw conflict;
  });
  await expect(CoreNetworkService.updateNode(userId, bills.id, { parentId: savings.id }))
    .resolves.toEqual({ ok: false, error: 'EXCEEDS_LIMIT' });
  expect(db.$transaction).toHaveBeenCalledTimes(2);
  expect(db.coreNetwork.update).not.toHaveBeenCalled();
});

test('rechecks ancestry if another move committed during the first transaction', async () => {
  db.$transaction.mockImplementationOnce(async () => {
    nodes.set(savings.id, { ...savings, parentId: bills.id });
    throw conflict;
  });
  await expect(CoreNetworkService.updateNode(userId, bills.id, { parentId: savings.id }))
    .resolves.toEqual({ ok: false, error: 'INVALID_PARENT' });
  expect(db.coreNetwork.update).not.toHaveBeenCalled();
});

test('reports a conflict after two retries and uses the same isolation for creation', async () => {
  db.$transaction.mockRejectedValue(conflict);
  await expect(CoreNetworkService.addNode(userId, {
    macroAssetId: bank.id, parentId: savings.id, name: 'New recipient', percentage: 10,
  })).resolves.toEqual({ ok: false, error: 'CONFLICT' });
  expect(db.$transaction).toHaveBeenCalledTimes(3);
  expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
  expect(db.coreNetwork.create).not.toHaveBeenCalled();
});

test('retries a rolled-back create with the same request key and caches the successful result', async () => {
  jest.useFakeTimers();
  try {
    const { idempotencyMiddleware } = require('../src/presentation/middleware/idempotency.middleware');
    const req = {
      headers: { 'x-idempotency-key': 'create-network' },
      user: { id: userId },
      body: { macroAssetId: bank.id, parentId: savings.id, name: 'New recipient', percentage: 10 },
    } as AuthenticatedRequest;

    async function send() {
      const res = {
        locals: {},
        statusCode: 200,
        status(code: number) { this.statusCode = code; return this; },
        send: jest.fn(),
        json(body: unknown) { return this.send(JSON.stringify(body)); },
      };
      let action: Promise<void> | undefined;
      const response = res as unknown as Response;
      idempotencyMiddleware(req, response, () => { action = CoreNetworkController.addNode(req, response); });
      await action;
      return res.statusCode;
    }

    db.$transaction
      .mockRejectedValueOnce(conflict)
      .mockRejectedValueOnce(conflict)
      .mockRejectedValueOnce(conflict);
    expect(await send()).toBe(409);
    expect(await send()).toBe(201);
    expect(await send()).toBe(201);
    expect(db.coreNetwork.create).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
