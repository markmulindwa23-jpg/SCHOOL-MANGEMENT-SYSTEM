-- 0010: library, inventory and transport foundations.
CREATE TABLE library_books (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  isbn TEXT,
  title TEXT NOT NULL,
  author TEXT,
  category TEXT,
  total_copies INTEGER NOT NULL DEFAULT 1 CHECK (total_copies > 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (school_id,id),
  FOREIGN KEY (school_id) REFERENCES schools(id)
);
CREATE UNIQUE INDEX uq_library_isbn ON library_books(school_id,isbn) WHERE isbn IS NOT NULL AND isbn <> '';
CREATE TABLE library_loans (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  book_id INTEGER NOT NULL,
  student_id INTEGER NOT NULL,
  issued_on TEXT NOT NULL,
  due_on TEXT NOT NULL,
  returned_on TEXT,
  issued_by INTEGER,
  returned_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (due_on >= issued_on),
  UNIQUE (school_id,id),
  FOREIGN KEY (school_id,book_id) REFERENCES library_books(school_id,id),
  FOREIGN KEY (school_id,student_id) REFERENCES students(school_id,id),
  FOREIGN KEY (school_id,issued_by) REFERENCES users(school_id,id),
  FOREIGN KEY (school_id,returned_by) REFERENCES users(school_id,id)
);
CREATE INDEX idx_library_loans_active ON library_loans(school_id,student_id,due_on) WHERE returned_on IS NULL;

CREATE TABLE inventory_items (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  sku TEXT,
  name TEXT NOT NULL,
  category TEXT,
  unit TEXT NOT NULL DEFAULT 'unit',
  quantity_on_hand INTEGER NOT NULL DEFAULT 0 CHECK (quantity_on_hand >= 0),
  reorder_level INTEGER NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (school_id,id),
  FOREIGN KEY (school_id) REFERENCES schools(id)
);
CREATE UNIQUE INDEX uq_inventory_sku ON inventory_items(school_id,sku) WHERE sku IS NOT NULL AND sku <> '';
CREATE TABLE inventory_movements (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  reason TEXT,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (school_id,item_id) REFERENCES inventory_items(school_id,id),
  FOREIGN KEY (school_id,created_by) REFERENCES users(school_id,id)
);
CREATE TRIGGER inventory_no_negative_stock BEFORE INSERT ON inventory_movements
WHEN NEW.direction='out' AND
  (SELECT quantity_on_hand FROM inventory_items WHERE school_id=NEW.school_id AND id=NEW.item_id) < NEW.quantity
BEGIN SELECT RAISE(ABORT,'insufficient inventory stock'); END;
CREATE TRIGGER inventory_apply_movement AFTER INSERT ON inventory_movements
BEGIN
  UPDATE inventory_items SET quantity_on_hand=quantity_on_hand+
    CASE WHEN NEW.direction='in' THEN NEW.quantity ELSE -NEW.quantity END
  WHERE school_id=NEW.school_id AND id=NEW.item_id;
END;
CREATE TRIGGER inventory_movements_no_update BEFORE UPDATE ON inventory_movements
BEGIN SELECT RAISE(ABORT,'inventory movements are immutable'); END;
CREATE TRIGGER inventory_movements_no_delete BEFORE DELETE ON inventory_movements
BEGIN SELECT RAISE(ABORT,'inventory movements are immutable'); END;

CREATE TABLE transport_routes (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  pickup_points TEXT,
  fare_minor INTEGER NOT NULL DEFAULT 0 CHECK (fare_minor >= 0),
  is_active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (school_id,id),
  UNIQUE (school_id,name),
  FOREIGN KEY (school_id) REFERENCES schools(id)
);
CREATE TABLE transport_vehicles (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  registration_no TEXT NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity > 0),
  driver_user_id INTEGER,
  is_active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (school_id,id),
  UNIQUE (school_id,registration_no),
  FOREIGN KEY (school_id) REFERENCES schools(id),
  FOREIGN KEY (school_id,driver_user_id) REFERENCES users(school_id,id)
);
CREATE TABLE student_transport (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL,
  student_id INTEGER NOT NULL,
  route_id INTEGER NOT NULL,
  vehicle_id INTEGER,
  pickup_point TEXT,
  starts_on TEXT NOT NULL,
  ends_on TEXT,
  UNIQUE (school_id,student_id),
  FOREIGN KEY (school_id,student_id) REFERENCES students(school_id,id),
  FOREIGN KEY (school_id,route_id) REFERENCES transport_routes(school_id,id),
  FOREIGN KEY (school_id,vehicle_id) REFERENCES transport_vehicles(school_id,id)
);
CREATE INDEX idx_student_transport_route ON student_transport(school_id,route_id,vehicle_id);

INSERT INTO permissions (code,description) VALUES
 ('library.read','View library catalogue and loans'),
 ('library.manage','Manage library books and loans'),
 ('inventory.read','View school inventory'),
 ('inventory.manage','Manage inventory items and stock movements'),
 ('transport.read','View school transport'),
 ('transport.manage','Manage routes, vehicles and student transport');
INSERT INTO role_permissions
SELECT r.id,p.id FROM roles r JOIN permissions p
WHERE (r.code IN ('director','headteacher','deputy') AND p.code IN ('library.read','library.manage','inventory.read','inventory.manage','transport.read','transport.manage'))
   OR (r.code='teacher' AND p.code IN ('library.read','inventory.read','transport.read'))
   OR (r.code='secretary' AND p.code IN ('library.read','transport.read'));
