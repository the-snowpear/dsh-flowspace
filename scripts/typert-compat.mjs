// Adapt the published rc.3 generator in the local build cache; installed packages stay untouched.
function replaceOnce(source, before, after) {
  if (!source.includes(before)) throw new Error("Published Typert compatibility anchor not found");
  return source.replace(before, after);
}

export function adaptPublishedTypert(source) {
  source = replaceOnce(source,
    'if (declaration === void 0) return false;\n\t\tif (this.registrationForFile(declaration.getSourceFile().fileName)?.name === "@deepseek-ai/dsh-typert-protocol") return true;',
    'if (declaration === void 0) return false;\n\t\tif (/[/\\\\]@deepseek-ai[/\\\\]dsh-typert-protocol[/\\\\]/.test(declaration.getSourceFile().fileName)) return true;\n\t\tif (this.registrationForFile(declaration.getSourceFile().fileName)?.name === "@deepseek-ai/dsh-typert-protocol") return true;');
  source = replaceOnce(source,
    'if ((flags & ts.TypeFlags.TypeParameter) !== 0) this.fail(authoredType, "Remote codec contains an unresolved type parameter");',
    ['if ((flags & ts.TypeFlags.TemplateLiteral) !== 0) return add({',
     '  kind: "template-literal", head: type.texts[0],',
     '  spans: type.types.map((member, index) => ({ type: convert(member), text: type.texts[index + 1] })),',
     '});',
     'if ((flags & ts.TypeFlags.TypeParameter) !== 0) this.fail(authoredType, "Remote codec contains an unresolved type parameter");'].join("\n"));
  source = replaceOnce(source,
    '\t\t\tcase "template-literal":\n\t\t\tcase "type-query":\n\t\t\tcase "import-type":\n\t\t\tcase "predicate":',
    '\t\t\tcase "type-query":\n\t\t\tcase "import-type":\n\t\t\tcase "predicate":');
  source = replaceOnce(source,
    'case "object": return this.objectSchema(node.members, id, substitutions);',
    ['case "template-literal": {',
     '  const parts = [JSON.stringify(node.head)];',
     '  for (const span of node.spans) parts.push(this.typeSchema(span.type, substitutions), JSON.stringify(span.text));',
     '  return "z.templateLiteral([" + parts.join(", ") + "])";',
     '}',
     'case "object": return this.objectSchema(node.members, id, substitutions);'].join("\n"));
  source = replaceOnce(source,
    'this.fail(site, "Remote codec contains an unnamed recursive type")',
    'this.fail(site, "Remote codec contains an unnamed recursive type: " + this.checker.typeToString(type, site, ts.TypeFormatFlags.NoTruncation))');
  source = replaceOnce(source,
    'if (activeId !== void 0) {\n\t\t\t\tif (this.checker.isArrayType(type)',
    ['if (activeId !== void 0) {',
     '  if (type.isUnion() && type.aliasSymbol === void 0 && type.getSymbol() === void 0)',
     '    return this.addNode(authoredType, { kind: "union", types: type.types.map(convert) });',
     '\t\t\t\tif (this.checker.isArrayType(type)'].join("\n"));
  return source;
}
