import type { ZodType, ZodTypeDef } from 'zod';
import { badRequest } from './errors';

/** Parse request input, turning the first validation issue into a 400. */
export function parseOrBadRequest<T>(schema: ZodType<T, ZodTypeDef, unknown>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw badRequest(parsed.error.errors[0]?.message ?? 'Invalid request');
}
