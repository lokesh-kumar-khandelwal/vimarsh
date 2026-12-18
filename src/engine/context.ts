import type { GlossaryEntry, JoinHint, SchemaContext, SemanticProfile } from '../types';

export const DB_DIALECT = 'SQLite' as const;
export const DEMO_DATASET_ID = 'demo_ecommerce' as const;

export const ENUM_VALUES: Record<string, readonly string[]> = {
  'orders.status': ['pending', 'shipped', 'delivered', 'cancelled'],
  'customers.segment': ['Consumer', 'Corporate', 'Small Business'],
  'products.category': ['Electronics', 'Clothing', 'Home', 'Books', 'Sports'],
  'returns.reason': ['defective', 'wrong_item', 'not_needed', 'late_delivery'],
} as const;

export const FREE_FORM_TEXT_COLUMNS: readonly string[] = [
  'customers.name',
  'customers.city',
  'customers.state',
  'products.name',
] as const;

export const SENSITIVE_COLUMNS: readonly string[] = ['customers.email'] as const;

export const SENSITIVE_COLUMN_NAMES: readonly string[] = ['email'] as const;

export function isSensitiveIdentifier(identifier: string): boolean {
  const cleaned = identifier
    .trim()
    .replace(/^[`"[\s]+|[`"\s\]]+$/g, '')
    .toLowerCase();
  if (!cleaned) return false;
  if (SENSITIVE_COLUMNS.includes(cleaned)) return true;
  const parts = cleaned.split('.').map((p) => p.replace(/^[`"[\s]+|[`"\s\]]+$/g, ''));
  const colName = parts[parts.length - 1];
  return SENSITIVE_COLUMN_NAMES.includes(colName);
}

export const JOIN_HINTS: JoinHint[] = [
  {
    leftTable: 'orders',
    leftColumn: 'customer_id',
    rightTable: 'customers',
    rightColumn: 'customer_id',
    expression: 'orders.customer_id = customers.customer_id',
    description: 'Link each order to the customer who placed it.',
  },
  {
    leftTable: 'order_items',
    leftColumn: 'order_id',
    rightTable: 'orders',
    rightColumn: 'order_id',
    expression: 'order_items.order_id = orders.order_id',
    description: 'Link line items to their parent order header.',
  },
  {
    leftTable: 'order_items',
    leftColumn: 'product_id',
    rightTable: 'products',
    rightColumn: 'product_id',
    expression: 'order_items.product_id = products.product_id',
    description: 'Link line items to the catalog product.',
  },
  {
    leftTable: 'returns',
    leftColumn: 'order_id',
    rightTable: 'orders',
    rightColumn: 'order_id',
    expression: 'returns.order_id = orders.order_id',
    description: 'Link return records to the delivered order that was returned.',
  },
];

export const TABLE_DESCRIPTIONS: Record<string, string> = {
  customers: 'Registered customers across Consumer, Corporate, and Small Business segments.',
  products: 'Product catalog with current list price and unit cost across five categories.',
  orders: 'Order headers tracking lifecycle status, timestamps, and order-level discount percentage.',
  order_items: 'Individual line items within an order, storing quantity and pre-discount list unit_price.',
  returns: 'Post-delivery return records linked to delivered orders (an order is returned if it has >= 1 row here).',
};

export const COLUMN_DESCRIPTIONS: Record<string, string> = {
  'customers.customer_id': 'Primary key identifying the customer.',
  'customers.name': 'Full customer or account contact name (FREE-FORM text).',
  'customers.email': 'RESTRICTED SENSITIVE PII: Customer email address. Never query or expose.',
  'customers.city': 'Customer city (FREE-FORM text).',
  'customers.state': 'Two-letter US state code (FREE-FORM text).',
  'customers.signup_date': 'Local calendar date (YYYY-MM-DD) when the customer signed up.',
  'customers.segment': 'Customer segment enum: Consumer, Corporate, or Small Business.',

  'products.product_id': 'Primary key identifying the product.',
  'products.name': 'Catalog product title (FREE-FORM text).',
  'products.category': 'Product category enum: Electronics, Clothing, Home, Books, or Sports.',
  'products.price': 'Current catalog list price in USD.',
  'products.cost': 'Unit wholesale cost in USD (always less than price).',

  'orders.order_id': 'Primary key identifying the order.',
  'orders.customer_id': 'Foreign key referencing customers.customer_id.',
  'orders.status': "Order lifecycle status enum: 'pending', 'shipped', 'delivered', or 'cancelled'. Never 'returned'.",
  'orders.created_at': 'Local calendar date (YYYY-MM-DD) when the order was created (always set).',
  'orders.shipped_at': 'Local calendar date (YYYY-MM-DD) when shipped; NULL for pending and cancelled orders.',
  'orders.delivered_at': 'Local calendar date (YYYY-MM-DD) when delivered; NULL unless status is delivered.',
  'orders.discount_pct': 'Order-level percentage discount (0 to 100) applied to all items in the order.',

  'order_items.item_id': 'Primary key identifying the order line item.',
  'order_items.order_id': 'Foreign key referencing orders.order_id.',
  'order_items.product_id': 'Foreign key referencing products.product_id.',
  'order_items.quantity': 'Integer units ordered for this line item.',
  'order_items.unit_price': 'List price per unit BEFORE discount at the time of order.',

  'returns.return_id': 'Primary key identifying the return record.',
  'returns.order_id': 'Foreign key referencing orders.order_id (only delivered orders can have returns).',
  'returns.reason': 'Return reason enum: defective, wrong_item, not_needed, or late_delivery.',
  'returns.returned_at': 'Local calendar date (YYYY-MM-DD) when the return was filed (>= delivered_at).',
};

export const GLOSSARY: GlossaryEntry[] = [
  {
    term: 'revenue',
    category: 'metric',
    definition:
      "Total discounted order value over non-cancelled orders (status <> 'cancelled'). Returned orders still count.",
    formulaOrRule:
      "SUM(order_items.quantity * order_items.unit_price * (1 - orders.discount_pct / 100.0)) WHERE orders.status <> 'cancelled'",
  },
  {
    term: 'revenue before discounts',
    category: 'metric',
    definition:
      "Gross order value before order-level discount_pct over non-cancelled orders (status <> 'cancelled').",
    formulaOrRule:
      "SUM(order_items.quantity * order_items.unit_price) WHERE orders.status <> 'cancelled'",
  },
  {
    term: 'net revenue',
    category: 'metric',
    definition:
      'Discounted revenue over non-cancelled orders, excluding any order that has at least one row in the returns table.',
    formulaOrRule:
      "SUM(order_items.quantity * order_items.unit_price * (1 - orders.discount_pct / 100.0)) WHERE orders.status <> 'cancelled' AND NOT EXISTS (SELECT 1 FROM returns r WHERE r.order_id = orders.order_id)",
  },
  {
    term: 'returned order',
    category: 'entity',
    definition:
      "An order that has at least one row in the returns table. There is NO 'returned' value in orders.status; returns exist only for delivered orders.",
    formulaOrRule: 'EXISTS (SELECT 1 FROM returns r WHERE r.order_id = orders.order_id)',
  },
  {
    term: 'active customer',
    category: 'entity',
    definition:
      'A customer with at least one non-cancelled order created in the last 90 days.',
    formulaOrRule:
      "orders.status <> 'cancelled' AND orders.created_at >= {{days_ago_90}} AND orders.created_at <= {{today}}",
  },
  {
    term: 'DATE BASIS (1): Status + Period',
    category: 'date_rule',
    definition:
      'A status word combined with a period ("delivered orders last month", "shipped orders in March") applies the period to that status\'s own timestamp.',
    formulaOrRule:
      'delivered -> orders.delivered_at; shipped -> orders.shipped_at; cancelled and pending -> orders.created_at',
  },
  {
    term: 'DATE BASIS (2): Revenue Default',
    category: 'date_rule',
    definition:
      'Revenue questions with no status or timing word default their date filter to orders.created_at. This never supplies a missing breakdown or GROUP BY dimension (which requires A7 clarification).',
    formulaOrRule: 'Default date filter column for revenue: orders.created_at',
  },
  {
    term: 'DATE BASIS (3): Return Timing',
    category: 'date_rule',
    definition:
      'Questions specifically about when returns occurred ("returns last month") use returns.returned_at.',
    formulaOrRule: 'Return timing column: returns.returned_at',
  },
  {
    term: 'DATE BASIS (4): Ambiguous Order Dates',
    category: 'date_rule',
    definition:
      'Order counts, listings, and other order metrics that have a period or time grouping ("orders last month", "orders by date") but no stated date column and no status word have NO default date: they are ambiguous and require clarification.',
    formulaOrRule: 'Clarify between orders.created_at, orders.shipped_at, and orders.delivered_at',
  },
  {
    term: 'Top N Default',
    category: 'default_rule',
    definition:
      '"Top N" (e.g., "top customers by revenue") defaults to LIMIT 10 only when the ranking metric itself is unambiguous.',
    formulaOrRule: 'Default N = 10 when metric is specified; if ranking metric is missing, CLARIFY.',
  },
  {
    term: 'All-Time Default',
    category: 'default_rule',
    definition:
      'Totals and rankings for revenue, order counts, or customer counts with no time wording are answered over all time and stated in assumptions.',
    formulaOrRule: 'No date filter applied; include "All-time period assumed" in assumptions.',
  },
];

function cleanNormalizedIdent(raw: string): string {
  return raw
    .trim()
    .replace(/^[`"[\s]+|[`"\s\]]+$/g, '')
    .toLowerCase();
}

export interface SensitiveMatcher {
  readonly qualifiedColumns: ReadonlySet<string>;
  readonly columnNames: ReadonlySet<string>;
  readonly displayLabel: string;
  readonly isEmpty: boolean;
  matchesIdentifier: (identifier: string) => boolean;
  matchesQualified: (tableName: string, columnName: string) => boolean;
}

/**
 * Builds a dataset-scoped matcher for Step 7 sensitive-column enforcement.
 * - When `schemaContext` is omitted, defaults to the built-in demo e-commerce sensitive set.
 * - When `schemaContext` is provided, derives rules strictly from that dataset's metadata
 *   (so custom datasets never inherit demo `customers.email` rules unless declared).
 */
export function buildSensitiveMatcher(schemaContext?: SchemaContext): SensitiveMatcher {
  const qualifiedColumns = new Set<string>();
  const columnNames = new Set<string>();

  const registerEntry = (rawEntry: string) => {
    const cleaned = cleanNormalizedIdent(rawEntry);
    if (!cleaned) return;
    if (cleaned.includes('.')) {
      const parts = cleaned.split('.').map((p) => cleanNormalizedIdent(p)).filter(Boolean);
      if (parts.length >= 2) {
        const tbl = parts[parts.length - 2];
        const col = parts[parts.length - 1];
        qualifiedColumns.add(`${tbl}.${col}`);
        columnNames.add(col);
      } else if (parts.length === 1) {
        columnNames.add(parts[0]);
      }
    } else {
      columnNames.add(cleaned);
    }
  };

  if (!schemaContext) {
    for (const col of SENSITIVE_COLUMNS) registerEntry(col);
    for (const name of SENSITIVE_COLUMN_NAMES) registerEntry(name);
  } else {
    for (const col of schemaContext.sensitiveColumns ?? []) {
      registerEntry(col);
    }
    for (const name of schemaContext.sensitiveColumnNames ?? []) {
      registerEntry(name);
    }
    for (const col of schemaContext.semanticProfile?.sensitiveColumns ?? []) {
      registerEntry(col);
    }
    for (const meta of schemaContext.semanticProfile?.sensitiveColumnMetadata ?? []) {
      const tbl = cleanNormalizedIdent(meta.table);
      const col = cleanNormalizedIdent(meta.column);
      if (tbl && col) {
        qualifiedColumns.add(`${tbl}.${col}`);
        columnNames.add(col);
      }
    }
    for (const tbl of schemaContext.tables ?? []) {
      const tblNorm = cleanNormalizedIdent(tbl.name);
      for (const col of tbl.columns ?? []) {
        if (col.isSensitive) {
          const colNorm = cleanNormalizedIdent(col.name);
          if (tblNorm && colNorm) {
            qualifiedColumns.add(`${tblNorm}.${colNorm}`);
          }
          if (colNorm) {
            columnNames.add(colNorm);
          }
        }
      }
    }
  }

  const labelItems =
    qualifiedColumns.size > 0
      ? Array.from(qualifiedColumns)
      : Array.from(columnNames);

  return {
    qualifiedColumns,
    columnNames,
    displayLabel: labelItems.join(', '),
    isEmpty: qualifiedColumns.size === 0 && columnNames.size === 0,
    matchesIdentifier(identifier: string): boolean {
      if (qualifiedColumns.size === 0 && columnNames.size === 0) return false;
      const cleaned = cleanNormalizedIdent(identifier);
      if (!cleaned) return false;
      if (qualifiedColumns.has(cleaned)) return true;
      const parts = cleaned.split('.').map((p) => cleanNormalizedIdent(p));
      const colName = parts[parts.length - 1];
      return columnNames.has(colName);
    },
    matchesQualified(tableName: string, columnName: string): boolean {
      if (qualifiedColumns.size === 0 && columnNames.size === 0) return false;
      const tbl = cleanNormalizedIdent(tableName);
      const col = cleanNormalizedIdent(columnName);
      if (!col) return false;
      if (tbl && qualifiedColumns.has(`${tbl}.${col}`)) return true;
      return columnNames.has(col);
    },
  };
}

export function buildDemoEcommerceSemanticProfile(): SemanticProfile {
  return {
    datasetId: DEMO_DATASET_ID,
    tableDescriptions: { ...TABLE_DESCRIPTIONS },
    columnDescriptions: { ...COLUMN_DESCRIPTIONS },
    displayNames: {},
    enumValues: { ...ENUM_VALUES },
    freeFormColumns: [...FREE_FORM_TEXT_COLUMNS],
    sensitiveColumns: [...SENSITIVE_COLUMNS],
    sensitiveColumnMetadata: [
      {
        table: 'customers',
        column: 'email',
        reason: 'Customer email address (restricted PII)',
      },
    ],
    joinHints: JOIN_HINTS.map((h) => ({ ...h })),
    glossary: GLOSSARY.map((g) => ({ ...g })),
    relationships: JOIN_HINTS.map((h) => ({
      leftTable: h.leftTable,
      leftColumn: h.leftColumn,
      rightTable: h.rightTable,
      rightColumn: h.rightColumn,
      description: h.description,
    })),
    updatedAt: new Date().toISOString(),
  };
}
