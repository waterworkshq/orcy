import { describe, it, expectTypeOf } from 'vitest';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';

/**
 * Compile-time smoke test: verify that the package's Zod type provider
 * correctly infers request.body / request.query / request.params types.
 *
 * The compilers this type describes are installed in src/httpApp.ts
 * (lines 562 and 563: setValidatorCompiler / setSerializerCompiler).
 */

describe('ZodTypeProvider compile-time types', () => {
  it('infers body from Zod schema', () => {
    const bodySchema = z.object({ title: z.string(), priority: z.enum(['low', 'medium', 'high']) });
    type InferredBody = (ZodTypeProvider & { schema: typeof bodySchema })['validator'];
    expectTypeOf<InferredBody>().toEqualTypeOf<{ title: string; priority: 'low' | 'medium' | 'high' }>();
  });

  it('infers query from Zod schema', () => {
    const querySchema = z.object({ limit: z.number().optional(), offset: z.number().optional() });
    type InferredQuery = (ZodTypeProvider & { schema: typeof querySchema })['validator'];
    expectTypeOf<InferredQuery>().toEqualTypeOf<{ limit?: number; offset?: number }>();
  });

  it('infers params from Zod schema', () => {
    const paramsSchema = z.object({ id: z.string() });
    type InferredParams = (ZodTypeProvider & { schema: typeof paramsSchema })['validator'];
    expectTypeOf<InferredParams>().toEqualTypeOf<{ id: string }>();
  });

  it('falls back to unknown for non-Zod schemas', () => {
    type Inferred = (ZodTypeProvider & { schema: string })['validator'];
    expectTypeOf<Inferred>().toEqualTypeOf<unknown>();
  });
});
