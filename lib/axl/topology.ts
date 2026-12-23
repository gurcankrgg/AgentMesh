/**
 * Live topology polling for the orchestrator node.
 * Converts the raw AXL /topology response into our TopologySnapshot schema.
 */
import { AXLClient } from "./client";
import { resolvePeerNames } from "@/lib/stellar/registry";
import type { TopologySnapshot } from "@/lib/types";

const orchestrator = new AXLClient(9002);

export async function getTopologySnapshot(): Promise<TopologySnapshot | null> {
  try {
    const raw = await orchestrator.getTopology();
    const peerIds = (raw.peers ?? []).map((p) => p.public_key);
    const names = await resolvePeerNames(peerIds).catch(
      () => new Map<string, string | undefined>()
    );
    const peers = (raw.peers ?? []).map((p) => ({
      peerId: p.public_key,
      agentName: names.get(p.public_key),
      hops: 1,
      reachable: true,
      lastSeen: p.last_seen ?? new Date().toISOString(),
    }));
    return {
      selfPeerId: raw.our_public_key,
      peers,
      takenAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}
