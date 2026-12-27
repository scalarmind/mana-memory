// Mana Memory: this module stands in for a module of the hosted service.
// Mana Memory has no plan, so no memory is past one.
export async function refuseMemoryPastPlan(_transaction: unknown, _now: string): Promise<void> {}
export function planMayRefuseMemory(_now: string): boolean {
  return false;
}
