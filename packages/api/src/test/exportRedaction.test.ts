import { randomBytes, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { validatorCompiler } from 'fastify-type-provider-zod';
import jwt from 'jsonwebtoken';
import { describe, it, expect, vi } from 'vitest';
import { redactSensitiveHeaders } from '../config/integrationSecurity.js';
import { closeDb, initTestDb } from '../db/index.js';
import { createColumn } from '../repositories/column.js';
import { createHabitat } from '../repositories/habitat.js';
import { createMission } from '../repositories/mission.js';
import { createWebhookSubscriptionRecord } from '../repositories/webhookSubscription.js';
import { habitatExportRoutes } from '../routes/board-export.js';

describe('Export Redaction', () => {
  describe('redactSensitiveHeaders — unit', () => {
    it('redacts Authorization header', () => {
      const result = redactSensitiveHeaders({ Authorization: 'Bearer secret123' });
      expect(result.Authorization).toBe('[REDACTED]');
    });

    it('redacts Cookie header', () => {
      const result = redactSensitiveHeaders({ Cookie: 'session=abc123' });
      expect(result.Cookie).toBe('[REDACTED]');
    });

    it('redacts X-API-Key header', () => {
      const result = redactSensitiveHeaders({ 'X-API-Key': 'my-api-key' });
      expect(result['X-API-Key']).toBe('[REDACTED]');
    });

    it('redacts X-Auth-Token header', () => {
      const result = redactSensitiveHeaders({ 'X-Auth-Token': 'token123' });
      expect(result['X-Auth-Token']).toBe('[REDACTED]');
    });

    it('redacts headers with "secret" in name', () => {
      const result = redactSensitiveHeaders({ 'X-My-Secret-Value': 'supersecret' });
      expect(result['X-My-Secret-Value']).toBe('[REDACTED]');
    });

    it('redacts headers with "token" in name', () => {
      const result = redactSensitiveHeaders({ 'X-Csrf-Token': 'csrf-value' });
      expect(result['X-Csrf-Token']).toBe('[REDACTED]');
    });

    it('redacts headers with "key" in name', () => {
      const result = redactSensitiveHeaders({ 'Api-Key': 'key123' });
      expect(result['Api-Key']).toBe('[REDACTED]');
    });

    it('preserves non-sensitive headers', () => {
      const result = redactSensitiveHeaders({
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-Custom-Header': 'value',
      });
      expect(result['Content-Type']).toBe('application/json');
      expect(result['Accept']).toBe('application/json');
      expect(result['X-Custom-Header']).toBe('value');
    });

    it('handles empty headers object', () => {
      const result = redactSensitiveHeaders({});
      expect(Object.keys(result)).toHaveLength(0);
    });

    it('redacts multiple sensitive headers at once', () => {
      const result = redactSensitiveHeaders({
        Authorization: 'Bearer token',
        'Content-Type': 'application/json',
        Cookie: 'session=xyz',
        Accept: '*/*',
      });
      expect(result.Authorization).toBe('[REDACTED]');
      expect(result.Cookie).toBe('[REDACTED]');
      expect(result['Content-Type']).toBe('application/json');
      expect(result.Accept).toBe('*/*');
    });
  });

  describe('export sections — HTTP', () => {
    it('includes populated sections by default and honors an explicit columns-only selection', async () => {
      const app = Fastify();
      const secret = randomBytes(32).toString('hex');
      vi.stubEnv('JWT_SECRET', secret);
      try {
        await initTestDb();
        const habitat = createHabitat({ name: 'Export Habitat' });
        const column = createColumn({ habitatId: habitat.id, name: 'Todo', order: 0 });
        createMission({
          habitatId: habitat.id,
          columnId: column.id,
          title: 'Export Mission',
          createdBy: 'export-admin',
        });
        createWebhookSubscriptionRecord({
          id: randomUUID(),
          habitatId: habitat.id,
          name: 'Export Webhook',
          url: 'https://example.invalid/webhook',
          secret: 'fixture-secret',
          events: [],
          headers: {},
          format: 'standard',
        });

        app.setValidatorCompiler(validatorCompiler);
        await app.register(habitatExportRoutes, { prefix: '/api' });
        const token = jwt.sign(
          { sub: 'export-admin', username: 'export-admin', role: 'admin' },
          secret,
          { issuer: 'orcy' },
        );
        const headers = { authorization: `Bearer ${token}` };
        const url = `/api/habitats/${habitat.id}/export`;

        const defaultExport = await app.inject({ method: 'GET', url, headers });
        expect(defaultExport.statusCode).toBe(200);
        expect(defaultExport.json()).toMatchObject({
          version: 2,
          habitat: {
            columns: [{ name: 'Todo' }],
            missions: [{ title: 'Export Mission' }],
            webhooks: [{ name: 'Export Webhook' }],
          },
        });

        const selectedExport = await app.inject({ method: 'GET', url: `${url}?include=columns`, headers });
        expect(selectedExport.statusCode).toBe(200);
        expect(selectedExport.json()).toMatchObject({
          version: 2,
          habitat: { columns: [{ name: 'Todo' }], missions: [], webhooks: [] },
        });
      } finally {
        try {
          await app.close();
        } finally {
          closeDb();
          vi.unstubAllEnvs();
        }
      }
    });
  });
});
