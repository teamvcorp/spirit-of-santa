/** The four browser functions this add-on uses, typed by hand: smaller than a package, and it shows how little it can do. */
declare const chrome: {
  i18n: { getMessage(name: string, values?: string[]): string };
  tabs: { query(q: { active: true; currentWindow: true }): Promise<{ id?: number }[]> };
  scripting: { executeScript<T>(o: { target: { tabId: number }; func: () => T }): Promise<{ result?: T }[]> };
};
