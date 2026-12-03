export interface ToolParameterSchemaNode {
  type?: string;
  description?: string;
  enum?: readonly unknown[];
  properties?: Record<string, ToolParameterSchemaNode>;
  required?: readonly string[];
  items?: ToolParameterSchemaNode;
}

export interface ToolFunctionDeclarationLike {
  name: string;
  description?: string;
  parameters?: ToolParameterSchemaNode;
}

export type ToolSchemaValidationResult =
  | {
      ok: true;
      normalizedArgs: Record<string, unknown>;
    }
  | {
      ok: false;
      code: "unknown_tool" | "validation_failure";
      error: string;
    };

/**
 * Fields where an explicit empty string ("") is semantically valid (e.g. writing
 * an empty file, deleting text with edit_file new_string="", clearing env value="").
 */
const ALLOW_EMPTY_REQUIRED_STRING_FIELDS = new Set([
  "content",
  "new_string",
  "value",
  "text",
  "summary",
  "description",
  "notes",
  "reason",
  "user_answer",
  "explanation",
  "stdout",
  "stderr",
  "raw",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateSchemaNode(
  toolName: string,
  value: unknown,
  schema: ToolParameterSchemaNode | undefined,
  fieldPath: string,
): string | null {
  if (!schema || !schema.type) return null;

  const expectedType = String(schema.type).toUpperCase();

  switch (expectedType) {
    case "STRING": {
      if (typeof value !== "string") {
        return `Invalid argument '${fieldPath}' for '${toolName}': expected STRING.`;
      }
      if (Array.isArray(schema.enum) && schema.enum.length > 0 && !schema.enum.includes(value)) {
        if (toolName === "run_check" && fieldPath === "check") {
          return `Invalid check '${value}'. Only allowlisted project checks (${schema.enum.map((v) => `'${String(v)}'`).join(", ")}) are permitted.`;
        }
        return `Invalid ${fieldPath} '${value}' for '${toolName}': must be one of [${schema.enum.map((v) => String(v)).join(", ")}].`;
      }
      return null;
    }

    case "INTEGER": {
      if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
        return `Invalid argument '${fieldPath}' for '${toolName}': expected finite INTEGER.`;
      }
      if (Array.isArray(schema.enum) && schema.enum.length > 0 && !schema.enum.includes(value)) {
        return `Invalid argument '${fieldPath}' for '${toolName}': value ${value} is not in allowed enum.`;
      }
      return null;
    }

    case "NUMBER": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return `Invalid argument '${fieldPath}' for '${toolName}': expected finite NUMBER.`;
      }
      if (Array.isArray(schema.enum) && schema.enum.length > 0 && !schema.enum.includes(value)) {
        return `Invalid argument '${fieldPath}' for '${toolName}': value ${value} is not in allowed enum.`;
      }
      return null;
    }

    case "BOOLEAN": {
      if (typeof value !== "boolean") {
        return `Invalid argument '${fieldPath}' for '${toolName}': expected BOOLEAN.`;
      }
      return null;
    }

    case "ARRAY": {
      if (!Array.isArray(value)) {
        return `Invalid argument '${fieldPath}' for '${toolName}': expected ARRAY.`;
      }
      if (schema.items) {
        for (let i = 0; i < value.length; i += 1) {
          const itemErr = validateSchemaNode(
            toolName,
            value[i],
            schema.items,
            `${fieldPath}[${i}]`,
          );
          if (itemErr) return itemErr;
        }
      }
      return null;
    }

    case "OBJECT": {
      if (!isPlainObject(value)) {
        return `Invalid argument '${fieldPath}' for '${toolName}': expected OBJECT.`;
      }
      const requiredSet = new Set(schema.required ?? []);
      for (const reqField of requiredSet) {
        const reqVal = value[reqField];
        if (reqVal === undefined || reqVal === null) {
          if (toolName === "run_check" && reqField === "check") {
            return "Invalid check ''. Missing required 'check' argument ('typecheck', 'build', or 'test').";
          }
          return `Missing required argument '${fieldPath === "$" ? reqField : `${fieldPath}.${reqField}`}' for '${toolName}'.`;
        }
        const propSchema = schema.properties?.[reqField];
        if (
          propSchema?.type?.toUpperCase() === "STRING" &&
          typeof reqVal === "string" &&
          !ALLOW_EMPTY_REQUIRED_STRING_FIELDS.has(reqField) &&
          reqVal.trim().length === 0
        ) {
          if (toolName === "run_check" && reqField === "check") {
            return "Invalid check ''. Empty 'check' argument is not permitted.";
          }
          const reqName = fieldPath === "$" ? reqField : `${fieldPath}.${reqField}`;
          return `Invalid argument '${reqName}' for '${toolName}': requires a non-empty '${reqName}' STRING.`;
        }
      }

      if (schema.properties) {
        for (const [propKey, propSchema] of Object.entries(schema.properties)) {
          if (value[propKey] === undefined) continue;
          // Allow optional null only when not required
          if (value[propKey] === null) {
            if (requiredSet.has(propKey)) {
              return `Missing required argument '${propKey}' for '${toolName}'.`;
            }
            continue;
          }
          const subPath = fieldPath === "$" ? propKey : `${fieldPath}.${propKey}`;
          const propErr = validateSchemaNode(toolName, value[propKey], propSchema, subPath);
          if (propErr) return propErr;
        }
      }
      return null;
    }

    default:
      return null;
  }
}

function validateSemanticToolContract(
  toolName: string,
  args: Record<string, unknown>,
): string | null {
  switch (toolName) {
    case "set_env": {
      const shouldDelete = args.delete === true;
      const shouldList = args.list === true;
      const key = typeof args.key === "string" ? args.key.trim() : "";
      const dotenv = typeof args.dotenv === "string" ? args.dotenv.trim() : "";
      if (!shouldDelete && !shouldList && !key && !dotenv) {
        return "Invalid arguments for 'set_env': provide 'key' with 'value', 'dotenv', 'delete: true', or 'list: true'.";
      }
      if (shouldDelete && !key) {
        return "Invalid arguments for 'set_env': delete=true requires a non-empty 'key'.";
      }
      if (key && !shouldDelete && typeof args.value !== "string") {
        return "Invalid arguments for 'set_env': setting 'key' requires a STRING 'value'.";
      }
      return null;
    }

    case "db_execute": {
      const shouldReset = args.reset === true;
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!shouldReset && !query) {
        return "Invalid arguments for 'db_execute': requires a non-empty SQL 'query' or reset=true.";
      }
      return null;
    }

    case "execute_mcp_tool": {
      if (args.arguments_json !== undefined && args.arguments_json !== null) {
        if (typeof args.arguments_json !== "string") {
          return "Invalid argument 'arguments_json' for 'execute_mcp_tool': expected JSON STRING.";
        }
        if (args.arguments_json.trim()) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(args.arguments_json);
          } catch (err) {
            return `Invalid argument 'arguments_json' for 'execute_mcp_tool': invalid JSON (${err instanceof Error ? err.message : String(err)}).`;
          }
          if (!isPlainObject(parsed)) {
            return "Invalid argument 'arguments_json' for 'execute_mcp_tool': JSON payload must decode to an object.";
          }
        }
      }
      const capId = typeof args.capability_id === "string" ? args.capability_id.trim() : "";
      const serverId = typeof args.server_id === "string" ? args.server_id.trim() : "";
      const mcpTool = typeof args.tool_name === "string" ? args.tool_name.trim() : "";
      if (!capId && !(serverId && mcpTool) && !mcpTool) {
        return "Invalid arguments for 'execute_mcp_tool': provide 'capability_id' or ('server_id' and 'tool_name').";
      }
      return null;
    }

    case "multi_edit": {
      const edits = args.edits;
      if (!Array.isArray(edits) || edits.length === 0) {
        return "Invalid arguments for 'multi_edit': 'edits' must be a non-empty ARRAY.";
      }
      if (edits.length > 30) {
        return "Invalid arguments for 'multi_edit': at most 30 edits per call.";
      }
      return null;
    }

    case "preview_interact": {
      const steps = args.steps;
      if (!Array.isArray(steps) || steps.length === 0) {
        return "Invalid arguments for 'preview_interact': 'steps' must be a non-empty ARRAY.";
      }
      if (steps.length > 15) {
        return "Invalid arguments for 'preview_interact': at most 15 steps per call.";
      }
      return null;
    }

    case "rename_file": {
      const fromPath =
        typeof args.from_path === "string" && args.from_path.trim()
          ? args.from_path.trim()
          : typeof args.from === "string"
            ? args.from.trim()
            : "";
      const toPath = typeof args.to_path === "string" ? args.to_path.trim() : "";
      if (!fromPath || !toPath) {
        return "Invalid arguments for 'rename_file': non-empty 'from_path' and 'to_path' are required.";
      }
      return null;
    }

    case "edit_file": {
      const oldStr = typeof args.old_string === "string" ? args.old_string : "";
      if (!oldStr) {
        return "Invalid argument 'old_string' for 'edit_file': non-empty STRING required.";
      }
      return null;
    }

    default:
      return null;
  }
}

function coerceValueToSchema(
  value: unknown,
  schema: ToolParameterSchemaNode | undefined,
): unknown {
  if (!schema || value === undefined || value === null) return value;

  const expectedType = schema.type ? String(schema.type).toUpperCase() : "";

  if (expectedType === "INTEGER") {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (/^-?\d+$/.test(trimmed)) {
        const parsed = Number.parseInt(trimmed, 10);
        if (Number.isSafeInteger(parsed)) return parsed;
      }
    }
    return value;
  }

  if (expectedType === "NUMBER") {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
    return value;
  }

  if (expectedType === "BOOLEAN") {
    if (typeof value === "string") {
      const lower = value.trim().toLowerCase();
      if (lower === "true") return true;
      if (lower === "false") return false;
    }
    return value;
  }

  if (expectedType === "ARRAY" && Array.isArray(value) && schema.items) {
    return value.map((item) => coerceValueToSchema(item, schema.items));
  }

  if ((expectedType === "OBJECT" || schema.properties) && isPlainObject(value)) {
    const props = schema.properties ?? {};
    const out: Record<string, unknown> = { ...value };
    for (const [k, propSchema] of Object.entries(props)) {
      if (out[k] !== undefined) {
        out[k] = coerceValueToSchema(out[k], propSchema);
      }
    }
    return out;
  }

  return value;
}

const POPUP_TOOLS_WITH_DEDICATED_VALIDATORS = new Set([
  "request_popup",
  "question_popup",
  "visual_demo_popup",
]);

export function validateErenToolArguments(
  toolName: string,
  args: unknown,
  declarations: ReadonlyArray<ToolFunctionDeclarationLike>,
): ToolSchemaValidationResult {
  const decl = declarations.find((d) => d.name === toolName);
  if (!decl) {
    return {
      ok: false,
      code: "unknown_tool",
      error: `Unknown or disallowed tool '${toolName}'.`,
    };
  }

  if (!isPlainObject(args)) {
    return {
      ok: false,
      code: "validation_failure",
      error: `Invalid arguments for '${toolName}': expected JSON OBJECT.`,
    };
  }

  const coercedArgs = decl.parameters
    ? (coerceValueToSchema(args, decl.parameters) as Record<string, unknown>)
    : args;

  // Popup tools enforce domain-specific PopupContractError codes inside their handler
  if (!POPUP_TOOLS_WITH_DEDICATED_VALIDATORS.has(toolName) && decl.parameters) {
    const schemaErr = validateSchemaNode(toolName, coercedArgs, decl.parameters, "$");
    if (schemaErr) {
      return {
        ok: false,
        code: "validation_failure",
        error: schemaErr,
      };
    }
  }

  const semanticErr = validateSemanticToolContract(toolName, coercedArgs);
  if (semanticErr) {
    return {
      ok: false,
      code: "validation_failure",
      error: semanticErr,
    };
  }

  return {
    ok: true,
    normalizedArgs: coercedArgs,
  };
}
