-- En bild per plats (stresstest 2026-11-28).
--
-- `addImage` läste högsta platsen och skrev sedan raden i två steg. Två
-- samtidiga uppladdningar fick då samma plats, och två bilder på plats 0
-- dubblade varje korgrad som slog upp produktens första bild.
--
-- Platserna numreras om i den ordning de visas, och en produkt kan sedan inte
-- ha två bilder på samma plats. Villkoret prövas när satsen är klar och inte
-- rad för rad, så att en omsortering i en enda sats kan byta plats på bilder.

update product_images pi
set position = ranked.position
from (
  select id, (row_number() over (partition by product_id order by position, id) - 1)::int as position
  from product_images
) ranked
where ranked.id = pi.id and ranked.position <> pi.position;

alter table product_images
  add constraint product_images_product_position_key
  unique (product_id, position) deferrable initially immediate;
