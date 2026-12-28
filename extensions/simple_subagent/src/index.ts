import type { ExtensionAPI } from 'pi';

export default class SimpleSubagent extends ExtensionAPI {
  greet(name: string): string {
    return `Hello, ${name}!`;
  }

  add(a: number, b: number): number {
    return a + b;
  }

  name: string;
  description: string;
  get tool(): any {
    return {
      greet: this.greet,
      add: this.add
    };
  }
}