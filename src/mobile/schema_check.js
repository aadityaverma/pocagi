// A small JSON-schema validator for the subset gbnf.js converts (pocagi's own reply and tool
// schemas). Used by the validator harness (validate_outputs.js) and by the tests to cross-check
// that the GBNF grammar accepts what the schema accepts. Returns a list of issues; [] = valid.

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const typeOk = (t, v) => (t === "number" ? typeof v === "number" && Number.isFinite(v) : t === typeOf(v));
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** @returns {string[]} issues, each "path: what" */
export function checkSchema(schema, value, root = schema, path = "$") {
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [`${path}: nothing is allowed here`];
  if (schema.$ref) {
    const m = /^#\/(\$defs|definitions)\/(.+)$/.exec(schema.$ref);
    const target = m && root[m[1]]?.[m[2]];
    if (!target) return [`${path}: unresolvable $ref ${schema.$ref}`];
    return checkSchema(target, value, root, path);
  }
  const issues = [];
  if ("const" in schema && !eq(schema.const, value)) issues.push(`${path}: must be ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => eq(e, value))) issues.push(`${path}: not one of the allowed values`);
  const alts = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alts)) {
    const ok = alts.filter((a) => checkSchema(a, value, root, path).length === 0).length;
    if (schema.oneOf ? ok !== 1 : ok === 0) issues.push(`${path}: matches ${ok} of the ${alts.length} alternatives`);
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeOk(t, value))) {
      issues.push(`${path}: expected ${types.join("|")}, got ${typeOf(value)}`);
      return issues;
    }
  }
  if (typeof value === "string") {
    const n = [...value].length;
    if (schema.minLength !== undefined && n < schema.minLength) issues.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && n > schema.maxLength) issues.push(`${path}: longer than ${schema.maxLength}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) issues.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) issues.push(`${path}: more than ${schema.maxItems} items`);
    const prefix = schema.prefixItems ?? [];
    value.forEach((v, i) => {
      const s = i < prefix.length ? prefix[i] : schema.items;
      if (s === false) issues.push(`${path}[${i}]: no item allowed here`);
      else if (s !== undefined) issues.push(...checkSchema(s, v, root, `${path}[${i}]`));
    });
  }
  if (isObj(value)) {
    const props = schema.properties ?? {};
    for (const r of schema.required ?? []) if (!(r in value)) issues.push(`${path}: missing "${r}"`);
    for (const [k, v] of Object.entries(value)) {
      if (k in props) issues.push(...checkSchema(props[k], v, root, `${path}.${k}`));
      else if (schema.additionalProperties === false) issues.push(`${path}: unexpected key "${k}"`);
      else if (isObj(schema.additionalProperties)) issues.push(...checkSchema(schema.additionalProperties, v, root, `${path}.${k}`));
    }
  }
  return issues;
}
