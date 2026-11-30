export function selectedAttendanceRecords<T extends { id: string }>(records: T[], selectedIds: Set<string>) {
  return records.filter((record) => selectedIds.has(record.id));
}

export async function confirmAttendanceRecords(
  recordIds: string[],
  confirmRecord: (id: string) => Promise<{ error: { message: string } | null }>,
) {
  const confirmedIds: string[] = [];

  for (const id of recordIds) {
    try {
      const { error } = await confirmRecord(id);
      if (error) return { confirmedIds, error: error.message || 'Erro desconhecido ao revisar a marcação.' };
      confirmedIds.push(id);
    } catch (error) {
      return {
        confirmedIds,
        error: error instanceof Error && error.message ? error.message : 'Erro de conexão desconhecido.',
      };
    }
  }

  return { confirmedIds, error: null };
}
