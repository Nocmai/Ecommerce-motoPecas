import React, { useEffect, useState } from 'react';
import { fetchExpirationJobRuns, type JobRunDto } from './expirationApi';
import { ReservationExpirationPanel } from './ReservationExpirationPanel';

export const AdminAuditPage: React.FC = () => {
  const [runs, setRuns] = useState<JobRunDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function loadRuns() {
    setError(null);
    try {
      const data = await fetchExpirationJobRuns(20);
      setRuns(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao carregar execuções do job.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadRuns();
  }, []);

  if (loading) {
    return (
      <p role="status" className="rounded border border-outline-variant bg-surface p-lg">
        Carregando auditoria de expiração de reservas...
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-md">
      {error && (
        <p role="alert" className="rounded border border-error bg-error-container p-md text-on-error-container">
          {error}
        </p>
      )}
      <ReservationExpirationPanel
        runs={runs}
        onJobCompleted={() => {
          void loadRuns();
        }}
      />
    </div>
  );
};
