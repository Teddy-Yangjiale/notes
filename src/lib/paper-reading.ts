import catalog from '../data/paper-reading-list.json';
import type { Note } from './notes';

export const paperCatalog = catalog;

export function catalogWithNotes(notes: Note[]) {
  const bySource = new Map(notes.map(note => [note.data.paperSource, note]));
  const byId = new Map(notes.map(note => [note.id, note]));
  return catalog.map(paper => ({
    ...paper,
    article: bySource.get(paper.source) ?? (paper.note ? byId.get(paper.note) : undefined),
  }));
}
