export type FoldPlan = { spans: [number, number][]; at: number; v?: number; overDefer?: boolean; nonce?: string; overPins?: boolean }
declare module 'claude-code' {
  interface PluginState {
    'fold': { plan: FoldPlan | null; lastNoticeTurn: number }
  }
}
