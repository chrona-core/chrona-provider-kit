import { agentProviderRegisterInput, type AgentProviderRegistration } from "@chrona/contracts/steward";

export async function syncProviders(providers: Iterable<AgentProviderRegistration>, call: (args: AgentProviderRegistration) => Promise<unknown>) {
  const failures: { id: string; error: unknown }[] = [];
  for (const provider of providers) {
    try { await call(agentProviderRegisterInput.parse(provider)); }
    catch (error) { failures.push({ id: provider.id, error }); }
  }
  return failures;
}
