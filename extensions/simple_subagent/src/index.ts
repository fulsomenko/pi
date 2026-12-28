import type { ExtensionAPI } from 'pi';

export default class SimpleSubagent extends ExtensionAPI {
  get greet(name: string): string {
    return `Hello, ${name}!`;
  }

  get add(a: number, b: number): number {
    return a + b;
  }

  get name(): string {
    return 'simple_subagent';
  }

  get description(): string {
    return 'A simple subagent that says hello and adds numbers.';
  }

  get tool(): any {
    return {
      greet: this.greet,
      add: this.add
    };
  }
}