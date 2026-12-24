import * as vscode from "vscode";
import { DailyAggregate, HistoryData, HistoryKind, HistoryTuple } from "./types";
import { appendHistoryEntry, localDateStr, mergeDaily } from "./usageMath";

const HISTORY_KEY = "claudeMeter.history";
const DAILY_KEY   = "claudeMeter.daily";
const KIND_KEY    = "claudeMeter.historyKind";

/** Persists usage history in globalState using compact tuples (see types.ts). */
export class HistoryStore {
  constructor(private readonly state: vscode.Memento) {}

  get(): HistoryData {
    return {
      recent: this.state.get<HistoryTuple[]>(HISTORY_KEY, []),
      daily: this.state.get<DailyAggregate[]>(DAILY_KEY, []),
    };
  }

  /**
   * Record one reading. Slot meanings differ between OAuth and admin accounts,
   * so history is cleared when the account type changes.
   */
  async record(
    kind: HistoryKind,
    slot1: number | null,
    slot2: number | null,
    now: Date = new Date()
  ): Promise<HistoryData> {
    const storedKind = this.state.get<HistoryKind>(KIND_KEY);
    // History written before the kind was tracked is kept as-is.
    const current = storedKind !== undefined && storedKind !== kind
      ? { recent: [], daily: [] }
      : this.get();

    const next: HistoryData = {
      recent: appendHistoryEntry(current.recent, [now.getTime(), slot1, slot2]),
      daily: mergeDaily(current.daily, localDateStr(now), slot1, slot2),
    };

    await Promise.all([
      this.state.update(HISTORY_KEY, next.recent),
      this.state.update(DAILY_KEY, next.daily),
      this.state.update(KIND_KEY, kind),
    ]);
    return next;
  }
}
