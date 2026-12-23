ALTER TABLE appointments
 ADD COLUMN customer_phone text NOT NULL DEFAULT '' CHECK (length(customer_phone) <= 50),
 ADD COLUMN notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 4000);
