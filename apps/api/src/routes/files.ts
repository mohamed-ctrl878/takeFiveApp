import express, { Router } from 'express';
import { DomainError } from '@tf/domain';
import { h } from '../http/async.js';
import { checkSignature, getObject, putObject } from '../lib/storage.js';

export const filesRouter = Router();

const MAGIC: [string, number[]][] = [['jpg', [0xff, 0xd8, 0xff]], ['png', [0x89, 0x50, 0x4e, 0x47]], ['webp', [0x52, 0x49, 0x46, 0x46]]];

filesRouter.put('/upload', express.raw({ type: () => true, limit: '10mb' }), h(async (req, res) => {
  const { key, exp, sig } = req.query as Record<string, string>;
  checkSignature('put', key!, exp!, sig!);
  const body = req.body as Buffer;
  const ext = key!.split('.').pop();
  const magic = MAGIC.find(([e]) => e === ext)?.[1];
  if (!Buffer.isBuffer(body) || !magic || !magic.every((b, i) => body[i] === b)) {
    throw new DomainError('VALIDATION_FAILED', 'File content does not match an allowed image type');
  }
  await putObject(key!, body);
  res.status(201).json({ key });
}));

filesRouter.get('/download', h(async (req, res) => {
  const { key, exp, sig } = req.query as Record<string, string>;
  checkSignature('get', key!, exp!, sig!);
  const ext = key!.split('.').pop();
  res.type(ext === 'jpg' ? 'image/jpeg' : `image/${ext}`).setHeader('Cache-Control', 'private, no-store');
  res.send(await getObject(key!));
}));
