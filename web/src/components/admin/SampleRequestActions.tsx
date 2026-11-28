'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button, ErrorNote, Select, formValues } from '@/components/admin/Fields';
import type { SampleRequestDetail } from '@/lib/sampleRequestsDb';
import { SAMPLE_STATUS_LABEL } from '@/lib/adminLabels';
import { adminRequest } from '@/lib/adminRequest';

/** Samma ordning som statusarna faktiskt går igenom. */
const STATUS_OPTIONS = ['new', 'in_progress', 'sent', 'declined'];

export default function SampleRequestActions({ request }: { request: SampleRequestDetail }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  return (
    <form
      className="grid gap-4"
      onSubmit={async event => {
        event.preventDefault();
        if (busy) return;
        setError(null);
        setSaved(false);
        const values = formValues(event.currentTarget);
        setBusy(true);
        const result = await adminRequest(`/api/admin/sample-requests/${request.id}`, {
          method: 'PATCH',
          body: { status: values.status },
          fallbackError: 'Kunde inte uppdatera provbeställningen.',
        });
        setBusy(false);
        if (!result.ok) return setError(result.error);
        setSaved(true);
        router.refresh();
      }}
    >
      <h2 className="font-heading text-xl">Hantering</h2>
      <Select
        label="Status"
        name="status"
        required
        options={STATUS_OPTIONS}
        labels={SAMPLE_STATUS_LABEL}
        defaultValue={request.status}
      />
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={busy}>
          {busy ? 'Sparar…' : 'Spara'}
        </Button>
        {saved && (
          <span className="text-sm" style={{ color: 'var(--adm-ok)' }}>
            Sparat.
          </span>
        )}
      </div>
      <ErrorNote>{error}</ErrorNote>
    </form>
  );
}
