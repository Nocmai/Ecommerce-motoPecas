/** Gerencia a lista de motos do cliente por meio das rotas autenticadas de garagem. */
import React, { useEffect, useState } from 'react';
import { ApiClientError, apiRequest } from '../services/apiClient';

interface GarageMoto {
  garage_id: string;
  brand: string;
  model: string;
  year: number;
  color: string | null;
  plate: string | null;
}

export const GaragePage: React.FC = () => {
  const [motos, setMotos] = useState<GarageMoto[]>([]);
  const [brand, setBrand] = useState('Honda');
  const [model, setModel] = useState('CG 160');
  const [year, setYear] = useState('2024');
  const [color, setColor] = useState('');
  const [plate, setPlate] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const data = await apiRequest<{ motos: GarageMoto[] }>('/api/garage');
      setMotos(data.motos);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        setError('Entre na sua conta para gerenciar Minha Garagem.');
      } else {
        setError(err instanceof Error ? err.message : 'Não foi possível carregar a garagem.');
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    try {
      await apiRequest<{ moto: GarageMoto }>('/api/garage', {
        method: 'POST',
        body: JSON.stringify({
          brand: brand.trim(),
          model: model.trim(),
          year: Number(year),
          color: color.trim() || undefined,
          plate: plate.trim() || undefined,
        }),
      });
      setColor('');
      setPlate('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível salvar a moto.');
    }
  }

  async function remove(garageId: string) {
    try {
      await apiRequest(`/api/garage/${encodeURIComponent(garageId)}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível remover a moto.');
    }
  }

  return (
    <section className="flex flex-col gap-lg" aria-label="Minha Garagem">
      <h1 className="font-headline text-headline-lg">Minha Garagem</h1>
      {error && <p role="alert" className="rounded border border-error bg-error-container p-md text-on-error-container">{error}</p>}
      <form onSubmit={(event) => void save(event)} className="grid grid-cols-1 md:grid-cols-3 gap-md rounded-md border border-outline-variant bg-surface p-lg">
        <label className="flex flex-col gap-xs font-label text-label-sm">
          Marca
          <input value={brand} maxLength={64} onChange={(event) => setBrand(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
        </label>
        <label className="flex flex-col gap-xs font-label text-label-sm">
          Modelo
          <input value={model} maxLength={64} onChange={(event) => setModel(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
        </label>
        <label className="flex flex-col gap-xs font-label text-label-sm">
          Ano
          <input type="number" min={1900} max={2100} value={year} onChange={(event) => setYear(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
        </label>
        <label className="flex flex-col gap-xs font-label text-label-sm">
          Cor
          <input value={color} maxLength={64} onChange={(event) => setColor(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
        </label>
        <label className="flex flex-col gap-xs font-label text-label-sm">
          Placa
          <input value={plate} maxLength={16} onChange={(event) => setPlate(event.target.value)} className="min-h-[44px] rounded border border-outline-variant px-sm" />
        </label>
        <button type="submit" className="min-h-[44px] self-end rounded bg-primary px-lg font-label text-label-lg text-on-primary">Salvar moto</button>
      </form>
      {loading ? (
        <p role="status">Carregando garagem...</p>
      ) : (
        <ul className="divide-y divide-outline-variant rounded-md border border-outline-variant bg-surface">
          {motos.map((moto) => (
            <li key={moto.garage_id} className="flex flex-wrap items-center justify-between gap-md p-lg">
              <div>
                <p className="font-title text-title-md">{moto.brand} {moto.model} / {moto.year}</p>
                {moto.color && <p className="font-body text-body-sm">Cor: {moto.color}</p>}
              </div>
              <button type="button" onClick={() => void remove(moto.garage_id)} className="min-h-[44px] rounded border border-outline-variant px-md">Remover</button>
            </li>
          ))}
          {motos.length === 0 && <li className="p-lg text-on-surface-variant">Nenhuma moto cadastrada.</li>}
        </ul>
      )}
    </section>
  );
};
