export type Command = {
  name: string;
  description: string;
};

// Tipos de bloque destacado (callouts) y su etiqueta legible en español.
const CALLOUT_TYPES: { type: string; label: string }[] = [
  { type: 'important', label: 'Importante' },
  { type: 'warning', label: 'Advertencia' },
  { type: 'danger', label: 'Peligro' },
  { type: 'note', label: 'Nota' },
  { type: 'info', label: 'Información' },
  { type: 'tip', label: 'Consejo' },
  { type: 'success', label: 'Éxito' },
  { type: 'quote', label: 'Cita' },
];

const calloutCommands: Command[] = CALLOUT_TYPES.flatMap(({ type, label }) => [
  { name: `/${type}-start`, description: `Inicia un bloque "${label}" (multilínea, admite título opcional)` },
  { name: `/${type}-end`, description: `Cierra el bloque "${label}"` },
  { name: `/${type}-line`, description: `Bloque "${label}" de una sola línea` },
]);

export const KNOWN_COMMANDS: Command[] = [
  { name: '/new-page', description: 'Inserta un salto de página' },
  ...calloutCommands,
];

export const KNOWN_COMMAND_NAMES = new Set(KNOWN_COMMANDS.map((c) => c.name));
