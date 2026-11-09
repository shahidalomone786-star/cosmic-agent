import { providerManager } from "../src/ai/provider-manager.ts";

const provider = providerManager.getProvider("antigravity");
if (provider.id !== "antigravity" || typeof provider.runInteraction !== "function") {
  throw new Error("Antigravity provider is not available.");
}

const result = await provider.runInteraction({
  input: "Search the web for today's date, then tell me what day of the week it is. Keep the final answer to one sentence.",
  onStatus: (transition) => {
    process.stderr.write(`STATUS ${JSON.stringify(transition)}\n`);
  },
  onStep: (step) => {
    process.stderr.write(`STEP ${JSON.stringify(step)}\n`);
  },
});

process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);