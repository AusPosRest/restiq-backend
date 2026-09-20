// Scoped public surface of pos/orders' framework-free kitchen-state core -
// the pos/bills barrel's twin (see ../bills/index.ts). kitchen/tickets (CAP-3
// expo, issue #165) derives the same kitchenState/servedAt the POS order view
// shows, through the exact same deriveKitchenState, without a NestJS module
// cycle (PosModule already imports KitchenModule).
export { deriveKitchenState } from './kitchen-state'
export type { KitchenState } from './kitchen-state'
