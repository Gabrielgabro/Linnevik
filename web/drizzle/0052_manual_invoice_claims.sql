-- Samma manuella faktura skapas inte två gånger (source_of_truth §10.9).
--
-- Formuläret låser knappen i en flik, men två flikar eller ett omsänt anrop
-- gav två numrerade fakturor till samma företag (stresstest 2026-11-28).
--
-- En rad per inskickning, med inskickningens innehåll som nyckel: företag,
-- mottagare, rader, frakt och villkor. Den som skriver raden först får skapa
-- fakturan. En likadan inskickning inom två minuter avvisas och pekar på
-- ordern som den första skapade. Raden tas bort om fakturan aldrig blev till.

create table manual_invoice_claims (
  fingerprint text primary key,
  order_id integer references orders(id) on delete set null,
  actor text not null,
  created_at timestamptz not null default now()
);
