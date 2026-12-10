export interface CustomCliPreset {
  id: string;
  name: string;
  command: string;
  defaultModel: string;
  promptMode: 'stdin' | 'arg';
  outputFormat: 'text' | 'ndjson';
  args: string;
  resumeArgs: string;
  listModelsArgs?: string;
}

export const CUSTOM_CLI_PRESETS: Record<string, CustomCliPreset> = {
  kimi: {
    id: 'kimi',
    name: 'Kimi CLI',
    command: 'kimi',
    defaultModel: 'default',
    promptMode: 'arg',
    outputFormat: 'ndjson',
    args: '--print --output-format stream-json {{?model:--model}} -p {{prompt}}',
    resumeArgs:
      '--print --output-format stream-json {{?model:--model}} --session {{sessionId}} -p {{prompt}}',
  },
  cursor: {
    id: 'cursor-agent',
    name: 'Cursor Agent CLI',
    command: 'cursor-agent',
    defaultModel: 'default',
    promptMode: 'arg',
    outputFormat: 'ndjson',
    args: '-p --output-format stream-json {{?model:--model}} {{prompt}}',
    resumeArgs:
      '-p --output-format stream-json --resume {{sessionId}} {{?model:--model}} {{prompt}}',
  },
  amp: {
    id: 'amp',
    name: 'Amp CLI',
    command: 'amp',
    defaultModel: 'default',
    promptMode: 'stdin',
    outputFormat: 'ndjson',
    args: '-x --stream-json',
    resumeArgs: 'threads continue {{sessionId}} -x --stream-json',
  },
  droid: {
    id: 'droid',
    name: 'Factory Droid CLI',
    command: 'droid',
    defaultModel: 'default',
    promptMode: 'arg',
    outputFormat: 'ndjson',
    args: 'exec --output-format stream-json {{?model:-m}} {{prompt}}',
    resumeArgs: 'exec --output-format stream-json -s {{sessionId}} {{?model:-m}} {{prompt}}',
  },
};
