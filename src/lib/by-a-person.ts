/** Whether a person did this. A click an agent makes over the bridge, or any
 *  script's, is not: the browser marks those. For what only a person may do. */
export const byAPerson = (e: { nativeEvent: Event }): boolean => e.nativeEvent.isTrusted;
