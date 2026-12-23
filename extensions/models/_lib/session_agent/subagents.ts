/**
 * Link a step's subagent launches to their transcripts (<sessionDir>/subagents/agent-<id>.{meta.json,jsonl}).
 * Ordinary subagents carry the launching toolUseId in their meta; teammates (meta with a name, no toolUseId)
 * are linked by the `name` input of the Agent call that started them.
 */

export type SubagentRef = {
  toolUseId: string;
  agentId: string;
  transcriptPath: string;
  finished: boolean;
};
export type Launch = {
  toolUseId: string;
  description: string;
  prompt: string;
  name?: string;
  at?: string;
};

type Meta = { toolUseId?: string; finished?: boolean; name?: string };

/** An empty or unreadable transcript was only just created, so it cannot predate the launch. */
const JUST_STARTED = Number.MAX_SAFE_INTEGER;

async function firstTimestamp(path: string): Promise<number> {
  try {
    using f = await Deno.open(path, { read: true });
    const buf = new Uint8Array(8192);
    const n = (await f.read(buf)) ?? 0;
    const line = new TextDecoder().decode(buf.subarray(0, n)).split("\n")[0];
    return Date.parse(JSON.parse(line).timestamp ?? "") || JUST_STARTED;
  } catch {
    return JUST_STARTED;
  }
}

/** `followed`: agentIds another step already links (never linked again by name). */
export async function findSubagents(
  sessionDir: string,
  launches: Launch[],
  followed: Set<string> = new Set(),
): Promise<SubagentRef[]> {
  const wanted = new Set(launches.map((l) => l.toolUseId));
  const dir = `${sessionDir}/subagents`;
  const out: SubagentRef[] = [];
  const byName = new Map<string, { agentId: string; meta: Meta }[]>();
  try {
    for await (const ent of Deno.readDir(dir)) {
      const m = ent.name.match(/^agent-(.+)\.meta\.json$/);
      if (!m) continue;
      let meta: Meta;
      try {
        meta = JSON.parse(await Deno.readTextFile(`${dir}/${ent.name}`));
      } catch {
        continue;
      }
      if (meta.toolUseId && wanted.has(meta.toolUseId)) {
        out.push({
          toolUseId: meta.toolUseId,
          agentId: m[1],
          transcriptPath: `${dir}/agent-${m[1]}.jsonl`,
          finished: meta.finished !== false,
        });
      } else if (!meta.toolUseId && meta.name) {
        byName.set(meta.name, [...(byName.get(meta.name) ?? []), {
          agentId: m[1],
          meta,
        }]);
      }
    }
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  const linked = new Set(out.map((r) => r.toolUseId));
  const taken = new Set([...followed, ...out.map((r) => r.agentId)]);
  for (const l of launches) {
    if (linked.has(l.toolUseId)) continue; // already linked by toolUseId
    const cands = (l.name ? byName.get(l.name) : undefined)?.filter((c) =>
      !taken.has(c.agentId)
    );
    if (!cands?.length) continue;
    // A name can be reused within a session: take the transcript that starts first after this launch.
    const at = Date.parse(l.at ?? "") || 0;
    let best = Infinity;
    let pick = cands[0];
    for (const c of cands) {
      const t = await firstTimestamp(`${dir}/agent-${c.agentId}.jsonl`);
      if (t >= at - 2_000 && t < best) [best, pick] = [t, c];
    }
    if (best === Infinity) continue;
    taken.add(pick.agentId);
    out.push({
      toolUseId: l.toolUseId,
      agentId: pick.agentId,
      transcriptPath: `${dir}/agent-${pick.agentId}.jsonl`,
      finished: pick.meta.finished !== false,
    });
  }
  const order = launches.map((l) => l.toolUseId);
  return out.sort((a, b) =>
    order.indexOf(a.toolUseId) - order.indexOf(b.toolUseId)
  );
}
