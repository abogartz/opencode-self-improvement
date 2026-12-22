const config = (await import("/Users/Alex/.config/opencode/opencode.jsonc")).default;
const settings = config.providers.evo.settings;
const core = "Stable system context for the cache probe. " + "stable-prefix ".repeat(100);
const relevanceA = "Relevant alpha memory. " + "alpha ".repeat(100);
const relevanceB = "Relevant beta memory. " + "beta ".repeat(100);
async function ask(messages: Array<Record<string, unknown>>) {
  const response = await fetch(`${settings.baseURL}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${settings.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "nemochonk", messages, max_tokens: 1, temperature: 0, reasoning_effort: "none", stream: false }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`EVO ${response.status}: ${JSON.stringify(body).slice(0, 500)}`);
  return {
    cached: body.usage?.cached_tokens ?? body.usage?.prompt_tokens_details?.cached_tokens,
    prompt: body.usage?.prompt_tokens,
    cacheHit: body.usage?.gufo?.cache_hit,
    missReason: body.usage?.gufo?.cache_miss_reason,
    commonPrefix: body.usage?.gufo?.cache_common_prefix_tokens,
  };
}
for (const mode of ["request-only", "persisted"] as const) {
  const nonce = `persistence-${mode}-${Date.now()}`;
  const system = [
    { role: "system", content: `OCSI persistence probe ${nonce}` },
    { role: "system", content: core },
  ];
  const stored: Array<Record<string, unknown>> = [];
  const requests = [];
  for (const [prompt, relevance] of [["first prompt", relevanceA], ["second prompt", relevanceB], ["third prompt", relevanceA]] as const) {
    const current = `${prompt}\n\n${relevance}`;
    requests.push(await ask([...system, ...stored, { role: "user", content: current }]));
    stored.push(
      { role: "user", content: mode === "persisted" ? current : prompt },
      { role: "assistant", content: "OK" },
    );
  }
  console.log(JSON.stringify({ mode, requests }, null, 2));
}
