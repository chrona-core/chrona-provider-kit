export function namespaceAliases(namespaceName: string, toolName?: string) {
  const group = namespaceName.replace(/^module_/, "");
  const aliases = [...new Set([group, group.replaceAll("_", "-")])].filter(alias => alias !== namespaceName);
  const prefix = `m_${group}_`;
  const shortName = toolName?.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
  return { aliases, shortName };
}
