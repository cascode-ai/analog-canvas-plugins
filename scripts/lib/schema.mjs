// A JSON Schema (2020-12) validator for the keywords the manifest schema uses,
// so the registry needs no dependency. A keyword outside this set throws when
// the validator is created, so the schema cannot ask for a check that never runs.

const KEYWORDS = new Set([
  '$schema', '$defs', '$ref', 'title', 'description',
  'type', 'enum', 'maxLength', 'pattern',
  'items', 'minItems', 'uniqueItems',
  'required', 'properties', 'additionalProperties', 'propertyNames',
  'if', 'then', 'else',
])
const TYPES = { object: 'an object', array: 'an array', string: 'a string' }

// Returns validate(value) → [{ pointer, message }], where pointer is the JSON
// Pointer of the offending value ('' for the document itself).
export function createValidator(root) {
  checkKeywords(root, '#')
  const resolve = ref => ref.slice(2).split('/').reduce((schema, key) => schema[key], root)

  function visit(schema, value, pointer, errors) {
    if (schema === false) return void errors.push({ pointer, message: 'is not allowed' })
    if (schema === true) return
    if (schema.$ref) visit(resolve(schema.$ref), value, pointer, errors)
    if (schema.type && typeOf(value) !== schema.type) {
      return void errors.push({ pointer, message: `must be ${TYPES[schema.type]}` })
    }
    if (schema.enum && !schema.enum.includes(value)) {
      return void errors.push({ pointer, message: `must be one of ${quoteAll(schema.enum)}` })
    }
    if (typeof value === 'string') visitString(schema, value, pointer, errors)
    else if (Array.isArray(value)) visitArray(schema, value, pointer, errors)
    else if (typeOf(value) === 'object') visitObject(schema, value, pointer, errors)
    if (schema.if !== undefined) {
      const branch = errorsOf(schema.if, value, pointer).length === 0 ? schema.then : schema.else
      if (branch !== undefined) visit(branch, value, pointer, errors)
    }
  }

  function visitString(schema, value, pointer, errors) {
    if (schema.maxLength !== undefined && [...value].length > schema.maxLength) {
      errors.push({ pointer, message: `must be at most ${schema.maxLength} characters` })
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) {
      errors.push({ pointer, message: schema.title ? `must be ${schema.title}` : `must match ${schema.pattern}` })
    }
  }

  function visitArray(schema, value, pointer, errors) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push({ pointer, message: schema.minItems === 1 ? 'must not be empty' : `must have at least ${schema.minItems} items` })
    }
    if (schema.uniqueItems) {
      const repeated = value.find((item, index) => value.indexOf(item) !== index)
      if (repeated !== undefined) errors.push({ pointer, message: `must not repeat ${JSON.stringify(repeated)}` })
    }
    if (schema.items !== undefined) value.forEach((item, index) => visit(schema.items, item, `${pointer}/${index}`, errors))
  }

  function visitObject(schema, value, pointer, errors) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push({ pointer, message: `is missing "${key}"` })
    }
    for (const [key, item] of Object.entries(value)) {
      const child = `${pointer}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`
      if (schema.propertyNames && !schema.propertyNames.enum.includes(key)) {
        errors.push({ pointer: child, message: `is not ${schema.propertyNames.title}; use one of ${quoteAll(schema.propertyNames.enum)}` })
      }
      if (schema.properties && Object.hasOwn(schema.properties, key)) visit(schema.properties[key], item, child, errors)
      else if (schema.additionalProperties === false) {
        errors.push({ pointer: child, message: `is not a field of ${schema.title ?? 'this object'}` })
      } else if (schema.additionalProperties !== undefined) visit(schema.additionalProperties, item, child, errors)
    }
  }

  function errorsOf(schema, value, pointer) {
    const errors = []
    visit(schema, value, pointer, errors)
    return errors
  }

  return value => errorsOf(root, value, '')
}

function checkKeywords(schema, at) {
  if (typeof schema === 'boolean') return
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key)) throw new Error(`schema keyword "${key}" at ${at} is not supported`)
  }
  if (schema.type !== undefined && !Object.hasOwn(TYPES, schema.type)) throw new Error(`schema type "${schema.type}" at ${at} is not supported`)
  if (schema.$ref !== undefined && !schema.$ref.startsWith('#/$defs/')) throw new Error(`schema $ref "${schema.$ref}" at ${at} is not supported`)
  if (schema.propertyNames !== undefined && Object.keys(schema.propertyNames).some(key => !['title', 'enum'].includes(key))) {
    throw new Error(`propertyNames at ${at} supports only title and enum`)
  }
  const children = [
    ...Object.entries(schema.$defs ?? {}).map(([key, child]) => [`${at}/$defs/${key}`, child]),
    ...Object.entries(schema.properties ?? {}).map(([key, child]) => [`${at}/properties/${key}`, child]),
    ...['items', 'additionalProperties', 'if', 'then', 'else'].map(key => [`${at}/${key}`, schema[key]]),
  ]
  for (const [path, child] of children) if (child !== undefined) checkKeywords(child, path)
}

function typeOf(value) {
  if (value === null) return 'null'
  return Array.isArray(value) ? 'array' : typeof value
}

const quoteAll = values => values.map(value => JSON.stringify(value)).join(', ')
