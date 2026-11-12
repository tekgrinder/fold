export type FoldView = {
  status: string; tokens: number; budget: number; folded: number; turn: number
  doctor: boolean; problem?: string; more?: number; note?: string
}
declare module 'claude-code' {
  interface PluginState {
    'fold-band': { view: FoldView | null }
  }
}
