import { agentProviderRegisterInput, type AgentProviderRegistration } from "../../internal/contracts/src/steward/index";

export function createRegistrationManager<T>(archive: () => Promise<T>, publish: (value: T) => Promise<void>) {
  let pending = Promise.resolve();
  let dirty = false;
  function serialize<R>(work: () => Promise<R>): Promise<R> {
    const task = pending.then(work);
    pending = task.then(() => {}, () => {});
    return task;
  }
  async function register() {
    dirty = true;
    const value = await archive();
    await publish(value);
    dirty = false;
    return value;
  }
  return {
    serialize,
    register,
    async activate() { await serialize(register); },
    async refresh() { await serialize(async () => { if (dirty) await register(); }); },
  };
}

export async function syncProviders(providers: Iterable<AgentProviderRegistration>, call: (args: AgentProviderRegistration) => Promise<unknown>) {
  const failures: { id: string; error: unknown }[] = [];
  for (const provider of providers) {
    try { await call(agentProviderRegisterInput.parse(provider)); }
    catch (error) { failures.push({ id: provider.id, error }); }
  }
  return failures;
}
