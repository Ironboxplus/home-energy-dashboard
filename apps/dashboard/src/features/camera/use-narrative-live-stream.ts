"use client";

import * as React from "react";
import {
  cameraNarrativeStreamSnapshotSchema,
  cameraNarrativeStreamUpdateSchema,
  type CameraNarrativeStreamRequest,
} from "@/contracts/camera-narrative";
import { applyNarrativeStreamChanges } from "@/domain/camera/narrative-stream";

export type NarrativeLiveStream = {
  readonly requests: readonly CameraNarrativeStreamRequest[];
  /** The EventSource is open (it reconnects by itself after a drop). */
  readonly connected: boolean;
};

const IDLE: NarrativeLiveStream = { requests: [], connected: false };

/**
 * What each Qwen request on `.11` is doing, as it happens -- only while
 * `enabled` (the panel is open), so a closed panel holds no connection.
 * After a reconnect the server's opening snapshot replaces everything, so a
 * missed change can never leave a garbled answer behind.
 */
export function useNarrativeLiveStream(enabled: boolean): NarrativeLiveStream {
  const [state, setState] = React.useState<NarrativeLiveStream & { runId: string | null }>({ ...IDLE, runId: null });

  React.useEffect(() => {
    if (!enabled) return;
    const source = new EventSource("/api/v1/camera/narrative/live-stream");
    source.addEventListener("open", () => setState((previous) => ({ ...previous, connected: true })));
    source.addEventListener("error", () => setState((previous) => ({ ...previous, connected: false })));
    source.addEventListener("snapshot", (event) => {
      const parsed = cameraNarrativeStreamSnapshotSchema.safeParse(JSON.parse((event as MessageEvent<string>).data));
      if (parsed.success) setState({ runId: parsed.data.run_id, requests: parsed.data.requests, connected: true });
    });
    source.addEventListener("changes", (event) => {
      const parsed = cameraNarrativeStreamUpdateSchema.safeParse(JSON.parse((event as MessageEvent<string>).data));
      if (!parsed.success) return;
      setState((previous) => previous.runId === parsed.data.run_id
        ? { ...previous, requests: applyNarrativeStreamChanges(previous.requests, parsed.data.events) }
        : previous);
    });
    return () => {
      source.close();
      setState({ ...IDLE, runId: null });
    };
  }, [enabled]);

  return state;
}
