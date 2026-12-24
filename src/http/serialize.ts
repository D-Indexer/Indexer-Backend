import type { Response } from 'express';
import { z } from 'zod';

/**
 * A startup-compiled JSON serializer for a specific Zod schema.
 * Emits ONLY fields declared in the schema, stripping any undeclared or internal properties.
 */
export type CompiledSerializer<T = unknown> = (value: T) => string;

interface CompilerContext {
  fns: unknown[];
  counter: number;
}

function addHelper(ctx: CompilerContext, fn: unknown): string {
  const idx = ctx.fns.length;
  ctx.fns.push(fn);
  return `__h[${idx}]`;
}

function nextVar(ctx: CompilerContext, prefix: string): string {
  ctx.counter += 1;
  return `${prefix}${ctx.counter}`;
}

function unwrapSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  let current: z.ZodTypeAny = schema;
  // Unwrap transparent wrappers that do not change JSON representation
  while (true) {
    const def = current._def as {
      typeName?: string;
      innerType?: z.ZodTypeAny;
      schema?: z.ZodTypeAny;
    };
    if (
      def.typeName === z.ZodFirstPartyTypeKind.ZodDefault ||
      def.typeName === z.ZodFirstPartyTypeKind.ZodReadonly ||
      def.typeName === z.ZodFirstPartyTypeKind.ZodBranded ||
      def.typeName === z.ZodFirstPartyTypeKind.ZodCatch
    ) {
      if (def.innerType) {
        current = def.innerType;
        continue;
      }
    }
    if (def.typeName === z.ZodFirstPartyTypeKind.ZodEffects && def.schema) {
      current = def.schema;
      continue;
    }
    break;
  }
  return current;
}

function isOptionalSchema(schema: z.ZodTypeAny): { optional: boolean; inner: z.ZodTypeAny } {
  const unwrapped = unwrapSchema(schema);
  const def = unwrapped._def as { typeName?: string; innerType?: z.ZodTypeAny };
  if (def.typeName === z.ZodFirstPartyTypeKind.ZodOptional && def.innerType) {
    return { optional: true, inner: def.innerType };
  }
  return { optional: false, inner: unwrapped };
}

function serializeDate(value: unknown): string {
  if (value instanceof Date) {
    return `"${value.toISOString()}"`;
  }
  return JSON.stringify(String(value));
}

function serializeNumber(value: unknown): string {
  const num = Number(value);
  return Number.isFinite(num) ? String(num) : 'null';
}

function compileExpression(
  rawSchema: z.ZodTypeAny,
  expr: string,
  ctx: CompilerContext
): string {
  const schema = unwrapSchema(rawSchema);
  const def = schema._def as {
    typeName?: string;
    innerType?: z.ZodTypeAny;
    type?: z.ZodTypeAny;
    shape?: () => Record<string, z.ZodTypeAny>;
    valueType?: z.ZodTypeAny;
    options?: z.ZodTypeAny[];
    value?: unknown;
  };

  switch (def.typeName) {
    case z.ZodFirstPartyTypeKind.ZodString:
    case z.ZodFirstPartyTypeKind.ZodEnum:
    case z.ZodFirstPartyTypeKind.ZodNativeEnum:
      return `JSON.stringify(${expr})`;

    case z.ZodFirstPartyTypeKind.ZodNumber: {
      const numHelper = addHelper(ctx, serializeNumber);
      return `${numHelper}(${expr})`;
    }

    case z.ZodFirstPartyTypeKind.ZodBoolean:
      return `(${expr} ? "true" : "false")`;

    case z.ZodFirstPartyTypeKind.ZodDate: {
      const dateHelper = addHelper(ctx, serializeDate);
      return `${dateHelper}(${expr})`;
    }

    case z.ZodFirstPartyTypeKind.ZodNull:
      return '"null"';

    case z.ZodFirstPartyTypeKind.ZodLiteral:
      return JSON.stringify(JSON.stringify(def.value));

    case z.ZodFirstPartyTypeKind.ZodNullable: {
      const inner = def.innerType;
      if (!inner) return `JSON.stringify(${expr})`;
      const innerSerializer = compileSerializer(inner);
      const helper = addHelper(ctx, (val: unknown) =>
        val === null ? 'null' : innerSerializer(val)
      );
      return `${helper}(${expr})`;
    }

    case z.ZodFirstPartyTypeKind.ZodOptional: {
      const inner = def.innerType;
      if (!inner) return `JSON.stringify(${expr})`;
      const innerSerializer = compileSerializer(inner);
      const helper = addHelper(ctx, (val: unknown) =>
        val === undefined ? 'null' : innerSerializer(val)
      );
      return `${helper}(${expr})`;
    }

    case z.ZodFirstPartyTypeKind.ZodObject: {
      const shape = def.shape ? def.shape() : {};
      const fnName = compileObjectFunction(shape, ctx);
      return `${fnName}(${expr})`;
    }

    case z.ZodFirstPartyTypeKind.ZodArray: {
      const itemSchema = def.type;
      if (!itemSchema) return `JSON.stringify(${expr})`;
      const fnName = compileArrayFunction(itemSchema, ctx);
      return `${fnName}(${expr})`;
    }

    case z.ZodFirstPartyTypeKind.ZodRecord: {
      const valueSchema = def.valueType;
      if (!valueSchema) return `JSON.stringify(${expr})`;
      const fnName = compileRecordFunction(valueSchema, ctx);
      return `${fnName}(${expr})`;
    }

    case z.ZodFirstPartyTypeKind.ZodUnion:
    case z.ZodFirstPartyTypeKind.ZodDiscriminatedUnion: {
      const options = def.options ?? [];
      // Fast path for date | string timestamp unions
      const isDateOrString =
        options.length === 2 &&
        options.some((opt) => unwrapSchema(opt)._def.typeName === z.ZodFirstPartyTypeKind.ZodDate) &&
        options.some((opt) => unwrapSchema(opt)._def.typeName === z.ZodFirstPartyTypeKind.ZodString);
      if (isDateOrString) {
        const dateHelper = addHelper(ctx, serializeDate);
        return `${dateHelper}(${expr})`;
      }
      // General union: compile each branch and dispatch via safeParse
      const branches = options.map((opt) => ({
        schema: opt,
        serialize: compileSerializer(opt),
      }));
      const unionFn = (val: unknown): string => {
        for (const branch of branches) {
          if (branch.schema.safeParse(val).success) {
            return branch.serialize(val);
          }
        }
        return JSON.stringify(val);
      };
      const helper = addHelper(ctx, unionFn);
      return `${helper}(${expr})`;
    }

    case z.ZodFirstPartyTypeKind.ZodUnknown:
    case z.ZodFirstPartyTypeKind.ZodAny:
    default:
      return `JSON.stringify(${expr})`;
  }
}

function compileObjectFunction(
  shape: Record<string, z.ZodTypeAny>,
  ctx: CompilerContext
): string {
  const keys = Object.keys(shape);
  const lines: string[] = [];
  lines.push('if (obj === null || obj === undefined) return "null";');
  lines.push('let out = "{";');

  const hasOptional = keys.some((k) => {
    const field = shape[k];
    return field !== undefined && isOptionalSchema(field).optional;
  });

  if (hasOptional) {
    lines.push('let first = true;');
  }

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === undefined) continue;
    const fieldSchema = shape[key];
    if (!fieldSchema) continue;

    const { optional, inner } = isOptionalSchema(fieldSchema);
    const propAccess = `obj[${JSON.stringify(key)}]`;
    const keyJson = JSON.stringify(`${JSON.stringify(key)}:`);
    const v = nextVar(ctx, 'f');

    if (optional) {
      const valExpr = compileExpression(inner, v, ctx);
      lines.push(`{ const ${v} = ${propAccess};`);
      lines.push(`  if (${v} !== undefined) {`);
      lines.push(`    if (!first) out += ",";`);
      lines.push(`    first = false;`);
      lines.push(`    out += ${keyJson} + ${valExpr};`);
      lines.push(`  }`);
      lines.push(`}`);
    } else if (hasOptional) {
      const valExpr = compileExpression(inner, v, ctx);
      lines.push(`{ const ${v} = ${propAccess};`);
      lines.push(`  if (!first) out += ",";`);
      lines.push(`  first = false;`);
      lines.push(`  out += ${keyJson} + ${valExpr};`);
      lines.push(`}`);
    } else {
      const prefix = i === 0 ? `${JSON.stringify(key)}:` : `,${JSON.stringify(key)}:`;
      const valExpr = compileExpression(inner, propAccess, ctx);
      lines.push(`out += ${JSON.stringify(prefix)} + ${valExpr};`);
    }
  }

  lines.push('return out + "}";');

  const body = `return function serializeObject(obj) {\n${lines.join('\n')}\n};`;
  const fn = new Function('__h', body)(ctx.fns) as CompiledSerializer<Record<string, unknown>>;
  return addHelper(ctx, fn);
}

function compileArrayFunction(itemSchema: z.ZodTypeAny, ctx: CompilerContext): string {
  const itemExpr = compileExpression(itemSchema, 'arr[i]', ctx);
  const body = `return function serializeArray(arr) {
  if (!Array.isArray(arr)) return "[]";
  const len = arr.length;
  if (len === 0) return "[]";
  let out = "[" + ${itemExpr.replace(/arr\[i\]/g, 'arr[0]')};
  for (let i = 1; i < len; i++) {
    out += "," + ${itemExpr};
  }
  return out + "]";
};`;
  const fn = new Function('__h', body)(ctx.fns) as CompiledSerializer<unknown[]>;
  return addHelper(ctx, fn);
}

function compileRecordFunction(valueSchema: z.ZodTypeAny, ctx: CompilerContext): string {
  const valExpr = compileExpression(valueSchema, 'val', ctx);
  const body = `return function serializeRecord(rec) {
  if (rec === null || rec === undefined || typeof rec !== "object") return "null";
  const keys = Object.keys(rec);
  let out = "{";
  let first = true;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const val = rec[k];
    if (val === undefined) continue;
    if (!first) out += ",";
    first = false;
    out += JSON.stringify(k) + ":" + ${valExpr};
  }
  return out + "}";
};`;
  const fn = new Function('__h', body)(ctx.fns) as CompiledSerializer<Record<string, unknown>>;
  return addHelper(ctx, fn);
}

/**
 * Compiles a Zod schema once into a fast, leak-proof JSON serializer.
 * Only fields declared in the schema are emitted; undeclared properties are stripped.
 */
export function compileSerializer<T extends z.ZodTypeAny>(
  schema: T
): CompiledSerializer<z.input<T>> {
  const ctx: CompilerContext = { fns: [], counter: 0 };
  const expr = compileExpression(schema, 'input', ctx);
  return new Function(
    '__h',
    `return function serialize(input) { return ${expr}; };`
  )(ctx.fns) as CompiledSerializer<z.input<T>>;
}

/**
 * Serializes `payload` using a startup-compiled Zod serializer and sends it
 * with `Content-Type: application/json; charset=utf-8`.
 */
export function sendSerialized<T>(
  res: Response,
  serializer: CompiledSerializer<T>,
  payload: T,
  statusCode = 200
): void {
  res.status(statusCode);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.send(serializer(payload));
}
