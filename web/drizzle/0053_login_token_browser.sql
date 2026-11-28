-- En inloggningslänk loggar in en webbläsare, inte två (source_of_truth §12.1).
--
-- En förbrukad länk godtas en gång till inom två minuter, så att ett dubbelt
-- anrop från samma klick inte möts av "länken är redan använd". Fönstret
-- frågade inte vem som kom tillbaka: en annan webbläsare med samma länk fick
-- också en session (stresstest 2026-11-28).
--
-- `consumed_by` är hashen av ett slumptal som webbläsaren skapar och skickar
-- med när länken löses in. Bara samma slumptal släpps igenom en andra gång.

alter table customer_login_tokens add column consumed_by text;
