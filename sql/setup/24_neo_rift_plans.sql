-- Neo Card plans: 10 hour packs (single player). Safe to re-run.
-- Existing plans are switched off (not deleted) because issued cards reference them.
-- Customers buy on the website by WhatsApp; staff confirm the card in the admin panel as before.

UPDATE prepaid_plans SET active = false
WHERE name NOT IN ('5 hours','10 hours','15 hours','24 hours','48 hours','72 hours','4 days','5 days','6 days','1 week');

INSERT INTO prepaid_plans (name, price, minutes, active)
SELECT v.name, v.price, v.minutes, true
FROM (VALUES
  ('5 hours',  380,  300),
  ('10 hours', 700,  600),
  ('15 hours', 1000, 900),
  ('24 hours', 1550, 1440),
  ('48 hours', 2900, 2880),
  ('72 hours', 4100, 4320),
  ('4 days',   5300, 5760),
  ('5 days',   6500, 7200),
  ('6 days',   7600, 8640),
  ('1 week',   8700, 10080)
) AS v(name, price, minutes)
WHERE NOT EXISTS (SELECT 1 FROM prepaid_plans p WHERE p.name = v.name);

-- If a plan with the same name already exists, bring it to the new price and minutes.
UPDATE prepaid_plans p SET price = v.price, minutes = v.minutes, active = true
FROM (VALUES
  ('5 hours',380,300),('10 hours',700,600),('15 hours',1000,900),('24 hours',1550,1440),('48 hours',2900,2880),
  ('72 hours',4100,4320),('4 days',5300,5760),('5 days',6500,7200),('6 days',7600,8640),('1 week',8700,10080)
) AS v(name, price, minutes)
WHERE p.name = v.name;
