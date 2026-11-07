export type Mail = { id: string; from: string; subject: string; date: string; isUnread: boolean }

declare module 'claude-code' {
  interface PluginState {
    'agent-dms-notify': { pending: Mail[]; isShowingRead: boolean }
  }
}
