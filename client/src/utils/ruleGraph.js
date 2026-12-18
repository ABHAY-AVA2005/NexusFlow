export const ALLOWED_NODE_TYPES = ['source', 'math', 'filter', 'action'];

export const TELEMETRY_FIELDS = ['temperature', 'pressure', 'vibration'];

export const ACTION_SEVERITIES = ['info', 'warning', 'critical'];

export const NODE_CATALOG = [
  {
    type: 'source',
    title: 'Source',
    subtitle: 'Telemetry stream input',
    accent: '#0284c7',
    defaultLabel: 'Telemetry Source',
    defaultConfig: () => ({ field: 'temperature' })
  },
  {
    type: 'math',
    title: 'Math',
    subtitle: 'Scale numeric field by factor',
    accent: '#7c3aed',
    defaultLabel: 'Math Scale',
    defaultConfig: () => ({ field: 'temperature', factor: 1 })
  },
  {
    type: 'filter',
    title: 'Filter',
    subtitle: 'Keep values inside [min, max]',
    accent: '#d97706',
    defaultLabel: 'Range Filter',
    defaultConfig: () => ({ field: 'temperature', minimum: 0, maximum: 100 })
  },
  {
    type: 'action',
    title: 'Action',
    subtitle: 'Evaluate threshold & emit alert',
    accent: '#dc2626',
    defaultLabel: 'Alert Action',
    defaultConfig: () => ({
      field: 'temperature',
      threshold: 85,
      severity: 'warning',
      message: 'Threshold exceeded'
    })
  }
];

export function getNodeMeta(type) {
  return NODE_CATALOG.find((item) => item.type === type) || NODE_CATALOG[0];
}

export function isFiniteConfigNumber(rawValue) {
  if (
    rawValue === null ||
    rawValue === undefined ||
    rawValue === '' ||
    typeof rawValue === 'boolean' ||
    Array.isArray(rawValue) ||
    typeof rawValue === 'object'
  ) {
    return false;
  }
  const num = Number(rawValue);
  return Number.isFinite(num);
}

export function sanitizeNodeConfig(type, rawConfig = {}) {
  const cfg = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig) ? rawConfig : {};

  if (type === 'source') {
    const field = typeof cfg.field === 'string' ? cfg.field.trim() : '';
    return field ? { field } : {};
  }

  if (type === 'math') {
    const field = typeof cfg.field === 'string' ? cfg.field.trim() : '';
    const sanitized = { field };
    if (cfg.factor !== undefined && cfg.factor !== '' && cfg.factor !== null) {
      sanitized.factor = Number(cfg.factor);
    }
    return sanitized;
  }

  if (type === 'filter') {
    const field = typeof cfg.field === 'string' ? cfg.field.trim() : '';
    const sanitized = { field };
    if (cfg.minimum !== undefined && cfg.minimum !== '' && cfg.minimum !== null) {
      sanitized.minimum = Number(cfg.minimum);
    }
    if (cfg.maximum !== undefined && cfg.maximum !== '' && cfg.maximum !== null) {
      sanitized.maximum = Number(cfg.maximum);
    }
    return sanitized;
  }

  if (type === 'action') {
    const field = typeof cfg.field === 'string' ? cfg.field.trim() : '';
    const severity = ACTION_SEVERITIES.includes(cfg.severity) ? cfg.severity : 'warning';
    const sanitized = {
      field,
      severity
    };
    if (cfg.threshold !== undefined && cfg.threshold !== '' && cfg.threshold !== null) {
      sanitized.threshold = Number(cfg.threshold);
    }
    if (cfg.cooldownMs !== undefined && cfg.cooldownMs !== '' && cfg.cooldownMs !== null) {
      sanitized.cooldownMs = Number(cfg.cooldownMs);
    }
    if (typeof cfg.message === 'string' && cfg.message.trim()) {
      sanitized.message = cfg.message.trim();
    }
    return sanitized;
  }

  return {};
}

export function validateNodeConfig(nodeId, type, config = {}) {
  const errors = [];
  const cfg = config && typeof config === 'object' && !Array.isArray(config) ? config : null;

  if (!cfg) {
    return [`Node "${nodeId}" requires a configuration object.`];
  }

  if (!ALLOWED_NODE_TYPES.includes(type)) {
    return [`Node "${nodeId}" has unsupported type "${type}".`];
  }

  if (type === 'source') {
    if (cfg.field !== undefined && cfg.field !== null && typeof cfg.field !== 'string') {
      errors.push('Source field must be a string.');
    }
    return errors;
  }

  if (typeof cfg.field !== 'string' || !cfg.field.trim()) {
    errors.push('Field is required.');
  }

  if (type === 'math') {
    if (cfg.factor === null) {
      errors.push('Factor must be a finite number.');
    } else if (cfg.factor !== undefined && cfg.factor !== '') {
      if (!isFiniteConfigNumber(cfg.factor)) {
        errors.push('Factor must be a finite number.');
      }
    }
  }

  if (type === 'filter') {
    const hasMin = cfg.minimum !== undefined && cfg.minimum !== '';
    const hasMax = cfg.maximum !== undefined && cfg.maximum !== '';

    if (hasMin && !isFiniteConfigNumber(cfg.minimum)) {
      errors.push('Minimum must be a finite number.');
    }
    if (hasMax && !isFiniteConfigNumber(cfg.maximum)) {
      errors.push('Maximum must be a finite number.');
    }
    if (hasMin && hasMax && isFiniteConfigNumber(cfg.minimum) && isFiniteConfigNumber(cfg.maximum)) {
      if (Number(cfg.minimum) > Number(cfg.maximum)) {
        errors.push('Minimum cannot be greater than Maximum.');
      }
    }
  }

  if (type === 'action') {
    if (cfg.threshold === null) {
      errors.push('Threshold must be a finite number.');
    } else if (cfg.threshold !== undefined && cfg.threshold !== '') {
      if (!isFiniteConfigNumber(cfg.threshold)) {
        errors.push('Threshold must be a finite number.');
      }
    }
    if (cfg.severity !== undefined && cfg.severity !== '' && !ACTION_SEVERITIES.includes(cfg.severity)) {
      errors.push('Severity must be info, warning, or critical.');
    }
    if (cfg.cooldownMs !== undefined && cfg.cooldownMs !== '') {
      if (!isFiniteConfigNumber(cfg.cooldownMs) || Number(cfg.cooldownMs) < 0) {
        errors.push('Cooldown must be a non-negative finite number.');
      }
    }
  }

  return errors;
}

export function summarizeNodeConfig(type, config = {}) {
  const cfg = config || {};

  if (type === 'source') {
    return cfg.field ? `Focus: ${cfg.field}` : 'All telemetry records';
  }

  if (type === 'math') {
    const field = cfg.field || '—';
    const factor = cfg.factor !== undefined && cfg.factor !== '' ? cfg.factor : 1;
    return `${field} × ${factor}`;
  }

  if (type === 'filter') {
    const field = cfg.field || '—';
    const min = cfg.minimum !== undefined && cfg.minimum !== '' ? cfg.minimum : '-∞';
    const max = cfg.maximum !== undefined && cfg.maximum !== '' ? cfg.maximum : '+∞';
    return `${field} in [${min}, ${max}]`;
  }

  if (type === 'action') {
    const field = cfg.field || '—';
    const sev = (cfg.severity || 'warning').toUpperCase();
    if (cfg.threshold !== undefined && cfg.threshold !== '') {
      return `${sev}: ${field} ≥ ${cfg.threshold}`;
    }
    return `${sev}: always on ${field}`;
  }

  return '';
}

/**
 * Validates the complete rule metadata, node configurations, and graph topology
 * against backend graphCompiler.js + nodeOperators.js + rule.model.js constraints.
 */
export function validateRuleGraph({ graphId, name, nodes = [], edges = [] }) {
  const errors = [];

  if (!graphId || !String(graphId).trim()) {
    errors.push('Graph ID is required.');
  } else if (/\s/.test(String(graphId).trim())) {
    errors.push('Graph ID cannot contain spaces (use letters, numbers, hyphens, or underscores).');
  }

  if (!name || !String(name).trim()) {
    errors.push('Rule name is required.');
  }

  if (!Array.isArray(nodes) || nodes.length === 0) {
    errors.push('Rule must contain at least one node on the canvas.');
    return { valid: false, errors };
  }

  const nodeIds = new Set();
  const nodeMap = new Map();
  let sourceCount = 0;
  let actionCount = 0;

  for (const node of nodes) {
    if (!node || !node.id) {
      errors.push('Every node must have a valid ID.');
      continue;
    }
    if (nodeIds.has(node.id)) {
      errors.push(`Duplicate node ID detected: ${node.id}`);
      continue;
    }
    nodeIds.add(node.id);
    nodeMap.set(node.id, node);

    if (!ALLOWED_NODE_TYPES.includes(node.type)) {
      errors.push(`Node "${node.id}" has unsupported type "${node.type}".`);
      continue;
    }

    if (node.type === 'source') sourceCount += 1;
    if (node.type === 'action') actionCount += 1;

    const config = node.data?.config ?? node.config ?? {};
    const nodeErrors = validateNodeConfig(node.id, node.type, config);
    for (const msg of nodeErrors) {
      errors.push(`${getNodeMeta(node.type).title} (${node.data?.label || node.id}): ${msg}`);
    }
  }

  if (sourceCount === 0) {
    errors.push('Rule must include at least one Source node.');
  }

  if (actionCount === 0) {
    errors.push('Rule must include at least one Action node.');
  }

  const incomingCount = new Map();
  const adjacency = new Map();
  const seenEdges = new Set();

  for (const id of nodeIds) {
    incomingCount.set(id, 0);
    adjacency.set(id, []);
  }

  for (const edge of edges || []) {
    if (!edge || !edge.source || !edge.target) {
      errors.push('Every connection must have both a source and a target node.');
      continue;
    }
    if (!nodeIds.has(edge.source)) {
      errors.push(`Connection references missing source node "${edge.source}".`);
      continue;
    }
    if (!nodeIds.has(edge.target)) {
      errors.push(`Connection references missing target node "${edge.target}".`);
      continue;
    }
    if (edge.source === edge.target) {
      errors.push(`Node "${edge.source}" cannot connect to itself.`);
      continue;
    }
    const pairKey = `${edge.source}->${edge.target}`;
    if (seenEdges.has(pairKey)) {
      errors.push(`Duplicate connection between "${edge.source}" and "${edge.target}".`);
      continue;
    }
    seenEdges.add(pairKey);
    adjacency.get(edge.source).push(edge.target);
    incomingCount.set(edge.target, incomingCount.get(edge.target) + 1);
  }

  // Compiler connection constraints (graphCompiler.js lines 173-186)
  for (const [id, node] of nodeMap.entries()) {
    const incoming = incomingCount.get(id) || 0;
    if (node.type === 'source' && incoming > 0) {
      errors.push(`Source node "${node.data?.label || id}" cannot have incoming connections.`);
    }
    if (node.type !== 'source' && incoming === 0) {
      errors.push(
        `${getNodeMeta(node.type).title} node "${node.data?.label || id}" has no incoming connection.`
      );
    }
  }

  // Cycle detection via Kahn's algorithm
  const indegree = new Map(incomingCount);
  const queue = [];
  for (const [id, deg] of indegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  let visited = 0;
  for (let i = 0; i < queue.length; i += 1) {
    const curr = queue[i];
    visited += 1;
    for (const nextId of adjacency.get(curr) || []) {
      const nextDeg = indegree.get(nextId) - 1;
      indegree.set(nextId, nextDeg);
      if (nextDeg === 0) queue.push(nextId);
    }
  }

  if (visited !== nodeIds.size) {
    errors.push('Graph contains a cycle. Remove circular connections so data flows forward.');
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

/**
 * Converts a backend Rule document into React Flow nodes and edges.
 */
export function ruleToFlowGraph(rule) {
  const rawNodes = Array.isArray(rule?.nodes) ? rule.nodes : [];
  const rawEdges = Array.isArray(rule?.edges) ? rule.edges : [];

  // Compute simple topological rank fallback when positions are missing (e.g. API-created rules)
  const depthMap = new Map();
  const indegree = new Map();
  const adj = new Map();
  for (const n of rawNodes) {
    depthMap.set(n.id, 0);
    indegree.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of rawEdges) {
    if (adj.has(e.source) && indegree.has(e.target)) {
      adj.get(e.source).push(e.target);
      indegree.set(e.target, indegree.get(e.target) + 1);
    }
  }
  const q = [];
  for (const [id, deg] of indegree.entries()) {
    if (deg === 0) q.push(id);
  }
  for (let i = 0; i < q.length; i += 1) {
    const curr = q[i];
    const currDepth = depthMap.get(curr) || 0;
    for (const nxt of adj.get(curr) || []) {
      depthMap.set(nxt, Math.max(depthMap.get(nxt) || 0, currDepth + 1));
      indegree.set(nxt, indegree.get(nxt) - 1);
      if (indegree.get(nxt) === 0) q.push(nxt);
    }
  }

  const rowCounts = new Map();

  const nodes = rawNodes.map((node, index) => {
    const meta = getNodeMeta(node.type);
    const hasPosition =
      node.position &&
      typeof node.position.x === 'number' &&
      Number.isFinite(node.position.x) &&
      typeof node.position.y === 'number' &&
      Number.isFinite(node.position.y);

    let position;
    if (hasPosition) {
      position = { x: node.position.x, y: node.position.y };
    } else {
      const col = depthMap.get(node.id) ?? index;
      const row = rowCounts.get(col) || 0;
      rowCounts.set(col, row + 1);
      position = {
        x: 60 + col * 260,
        y: 80 + row * 140
      };
    }

    return {
      id: node.id,
      type: node.type,
      position,
      data: {
        label: node.data?.label || meta.defaultLabel,
        config: node.config && typeof node.config === 'object' ? { ...node.config } : {}
      }
    };
  });

  const edges = rawEdges.map((edge, idx) => ({
    id: edge.id || `edge-${edge.source}-${edge.target}-${idx}`,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.sourceHandle || undefined,
    targetHandle: edge.targetHandle || undefined,
    type: edge.type || 'smoothstep',
    animated: edge.animated !== undefined ? edge.animated : true
  }));

  return { nodes, edges };
}

/**
 * Converts React Flow nodes and edges back into the exact backend Rule graph payload.
 */
export function flowGraphToRulePayload({
  graphId,
  name,
  description,
  scope,
  nodes,
  edges
}) {
  return {
    graphId: String(graphId || '').trim(),
    name: String(name || '').trim(),
    description: String(description || '').trim(),
    scope: {
      deviceId: String(scope?.deviceId || '').trim() || 'all',
      deviceType: String(scope?.deviceType || '').trim() || 'all',
      location: String(scope?.location || '').trim() || 'all'
    },
    nodes: (nodes || []).map((node) => ({
      id: node.id,
      type: node.type,
      config: sanitizeNodeConfig(node.type, node.data?.config || {}),
      position: {
        x: Math.round(node.position?.x ?? 0),
        y: Math.round(node.position?.y ?? 0)
      },
      data: {
        label: String(node.data?.label || getNodeMeta(node.type).defaultLabel).trim()
      }
    })),
    edges: (edges || []).map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      ...(edge.sourceHandle ? { sourceHandle: edge.sourceHandle } : {}),
      ...(edge.targetHandle ? { targetHandle: edge.targetHandle } : {}),
      type: edge.type || 'smoothstep',
      animated: edge.animated !== undefined ? Boolean(edge.animated) : true
    }))
  };
}

export function createDefaultStarterGraph() {
  return {
    nodes: [
      {
        id: 'source-1',
        type: 'source',
        position: { x: 60, y: 120 },
        data: {
          label: 'Telemetry Source',
          config: { field: 'temperature' }
        }
      },
      {
        id: 'action-1',
        type: 'action',
        position: { x: 360, y: 120 },
        data: {
          label: 'Alert Action',
          config: {
            field: 'temperature',
            threshold: 85,
            severity: 'warning',
            message: 'High temperature threshold exceeded'
          }
        }
      }
    ],
    edges: [
      {
        id: 'edge-source-1-action-1',
        source: 'source-1',
        target: 'action-1',
        type: 'smoothstep',
        animated: true
      }
    ]
  };
}
