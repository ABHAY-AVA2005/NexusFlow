/**
 * @module server/compiler/graphCompiler
 * @description Turns a visual rule graph into a safe, ordered RxJS stream pipeline.
 * The graph is checked before execution so broken connections or node cycles cannot
 * silently produce incorrect alert behavior.
 */
const { merge, from } = require('rxjs');
const { share } = require('rxjs/operators');
const { getNodeOperator } = require('./nodeOperators');

const NODE_TYPES = new Set(['source', 'math', 'filter', 'action']);
const ALLOWED_SEVERITIES = new Set(['info', 'warning', 'critical']);

function isFiniteConfigNum(rawValue) {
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

function validateGraph(graph) {
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) {
    throw new Error('Graph payload must be an object.');
  }

  if (!Array.isArray(graph.nodes)) {
    throw new Error('Graph nodes must be an array.');
  }

  if (!Array.isArray(graph.edges)) {
    throw new Error('Graph edges must be an array.');
  }

  const nodeIds = new Set();

  for (const node of graph.nodes) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      throw new Error('Every node must be an object.');
    }

    if (!node.id || typeof node.id !== 'string') {
      throw new Error('Each node requires a string id.');
    }

    if (nodeIds.has(node.id)) {
      throw new Error(`Duplicate node id detected: ${node.id}`);
    }

    if (!NODE_TYPES.has(node.type)) {
      throw new Error(`Node ${node.id} has unsupported type: ${node.type}`);
    }

    if (!node.config || typeof node.config !== 'object' || Array.isArray(node.config)) {
      throw new Error(`Node ${node.id} requires a config object.`);
    }

    nodeIds.add(node.id);
  }

  const seenEdges = new Set();

  for (const edge of graph.edges) {
    if (!edge || typeof edge !== 'object' || Array.isArray(edge)) {
      throw new Error('Every edge must be an object.');
    }

    if (!edge.source || typeof edge.source !== 'string') {
      throw new Error('Each edge requires a string source.');
    }

    if (!edge.target || typeof edge.target !== 'string') {
      throw new Error('Each edge requires a string target.');
    }

    if (!nodeIds.has(edge.source)) {
      throw new Error(`Edge source not found: ${edge.source}`);
    }

    if (!nodeIds.has(edge.target)) {
      throw new Error(`Edge target not found: ${edge.target}`);
    }

    if (edge.source === edge.target) {
      throw new Error(`Node "${edge.source}" cannot connect to itself.`);
    }

    const edgeKey = `${edge.source}->${edge.target}`;
    if (seenEdges.has(edgeKey)) {
      throw new Error(`Duplicate edge detected between "${edge.source}" and "${edge.target}".`);
    }
    seenEdges.add(edgeKey);
  }

  return true;
}

/**
 * Validates individual node config parameters against nodeOperators runtime expectations.
 */
function validateNodeConfig(node) {
  const cfg = node.config || {};

  if (node.type === 'source') {
    if (cfg.field !== undefined && cfg.field !== null && typeof cfg.field !== 'string') {
      throw new Error(`Source node "${node.id}" config.field must be a string.`);
    }
    return true;
  }

  if (typeof cfg.field !== 'string' || !cfg.field.trim()) {
    throw new Error(`Node "${node.id}" (${node.type}) requires a non-empty string config.field.`);
  }

  if (node.type === 'math') {
    if (cfg.factor !== undefined && !isFiniteConfigNum(cfg.factor)) {
      throw new Error(`Node "${node.id}" requires a finite math factor.`);
    }
  }

  if (node.type === 'filter') {
    const hasMin = cfg.minimum !== undefined;
    const hasMax = cfg.maximum !== undefined;
    if (hasMin && !isFiniteConfigNum(cfg.minimum)) {
      throw new Error(`Node "${node.id}" requires a valid numeric filter minimum.`);
    }
    if (hasMax && !isFiniteConfigNum(cfg.maximum)) {
      throw new Error(`Node "${node.id}" requires a valid numeric filter maximum.`);
    }
    if (hasMin && hasMax && Number(cfg.minimum) > Number(cfg.maximum)) {
      throw new Error(`Node "${node.id}" filter minimum cannot exceed maximum.`);
    }
  }

  if (node.type === 'action') {
    if (cfg.threshold !== undefined && !isFiniteConfigNum(cfg.threshold)) {
      throw new Error(`Node "${node.id}" requires a finite action threshold.`);
    }
    if (cfg.severity !== undefined && cfg.severity !== '') {
      if (typeof cfg.severity !== 'string' || !ALLOWED_SEVERITIES.has(cfg.severity.trim())) {
        throw new Error(`Node "${node.id}" action severity must be info, warning, or critical.`);
      }
    }
    if (cfg.cooldownMs !== undefined) {
      if (!isFiniteConfigNum(cfg.cooldownMs) || Number(cfg.cooldownMs) < 0) {
        throw new Error(`Node "${node.id}" action cooldownMs must be a non-negative finite number.`);
      }
    }
  }

  return true;
}

/**
 * Authoritative rule-level validation matching frontend visual rule constraints plus runtime compiler checks.
 * Enforces structural validity and DAG acyclicity first, then full rule topology & node configs.
 */
function validateRuleDefinition(graph) {
  validateGraph(graph);
  topologicalSort(graph);

  if (graph.nodes.length === 0) {
    throw new Error('Rule must contain at least one node.');
  }

  const incoming = new Map(graph.nodes.map((node) => [node.id, 0]));
  for (const edge of graph.edges) {
    incoming.set(edge.target, (incoming.get(edge.target) || 0) + 1);
  }

  let sourceCount = 0;
  let actionCount = 0;

  for (const node of graph.nodes) {
    if (node.type === 'source') {
      sourceCount += 1;
      if ((incoming.get(node.id) || 0) > 0) {
        throw new Error(`Source node "${node.id}" cannot have incoming edges.`);
      }
    } else {
      if (node.type === 'action') {
        actionCount += 1;
      }
      if ((incoming.get(node.id) || 0) === 0) {
        throw new Error(
          `The ${node.type} node "${node.id}" has no connection. Connect it from an upstream node.`
        );
      }
    }

    validateNodeConfig(node);
  }

  if (sourceCount === 0) {
    throw new Error('Rule must include at least one source node.');
  }
  if (actionCount === 0) {
    throw new Error('Rule must include at least one action node.');
  }

  return true;
}

function topologicalSort(graph) {
  validateGraph(graph);

  // A node is ready only after all nodes that point to it have already run. This
  // dependency order prevents a filter or action from executing before its source data.
  const adjacency = new Map();
  const indegree = new Map();

  for (const node of graph.nodes) {
    adjacency.set(node.id, []);
    indegree.set(node.id, 0);
  }

  for (const edge of graph.edges) {
    adjacency.get(edge.source).push(edge.target);
    indegree.set(edge.target, indegree.get(edge.target) + 1);
  }

  const queue = [];
  for (const [nodeId, degree] of indegree.entries()) {
    if (degree === 0) {
      queue.push(nodeId);
    }
  }

  const order = [];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor];
    order.push(current);

    for (const nextNode of adjacency.get(current)) {
      indegree.set(nextNode, indegree.get(nextNode) - 1);
      if (indegree.get(nextNode) === 0) {
        queue.push(nextNode);
      }
    }
  }

  if (order.length !== graph.nodes.length) {
    throw new Error('Graph contains a cycle and cannot be compiled.');
  }

  return order;
}

function compileGraph(graph) {
  validateGraph(graph);

  const orderedNodes = topologicalSort(graph);
  const lookup = new Map(graph.nodes.map((node) => [node.id, node]));

  return {
    id: graph.id || 'graph-default',
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
    order: orderedNodes,
    nodes: orderedNodes.map((nodeId) => ({
      id: nodeId,
      type: lookup.get(nodeId).type,
      config: lookup.get(nodeId).config,
    })),
  };
}

function normalizeTelemetryStream(telemetry$) {
  if (!telemetry$) {
    throw new Error('Telemetry input must be an RxJS Observable or iterable of records.');
  }

  if (typeof telemetry$.pipe === 'function') {
    return telemetry$;
  }

  if (Array.isArray(telemetry$) || typeof telemetry$[Symbol.iterator] === 'function') {
    return from(telemetry$);
  }

  throw new Error('Telemetry input must be an RxJS Observable or iterable of records.');
}

function compileGraphToStream(graph, telemetry$) {
  const telemetryStream = normalizeTelemetryStream(telemetry$);

  const compiled = compileGraph(graph);
  const incoming = new Map(compiled.nodes.map((node) => [node.id, []]));
  const outgoing = new Map(compiled.nodes.map((node) => [node.id, []]));

  for (const edge of graph.edges) {
    incoming.get(edge.target).push(edge.source);
    outgoing.get(edge.source).push(edge.target);
  }

  const streams = new Map();

  for (const node of compiled.nodes) {
    const sources = incoming.get(node.id);
    const hasFanOut = outgoing.get(node.id).length > 1;

    if (node.type === 'source') {
      if (sources.length > 0) {
        throw new Error(`Source node ${node.id} cannot have incoming edges.`);
      }
      const node$ = telemetryStream.pipe(getNodeOperator(node));
      streams.set(node.id, hasFanOut ? node$.pipe(share()) : node$);
      continue;
    }

    if (sources.length === 0) {
      throw new Error(
        `The ${node.type} node "${node.id}" has no connection. ` +
        `Drag a line from the right dot of the previous node to this node's left dot.`
      );
    }

    const parents = sources.map((sourceId) => streams.get(sourceId));
    const input$ = parents.length === 1 ? parents[0] : merge(...parents);
    const node$ = input$.pipe(getNodeOperator(node));
    streams.set(node.id, hasFanOut ? node$.pipe(share()) : node$);
  }

  const outputStreams = compiled.nodes
    .filter((node) => outgoing.get(node.id).length === 0)
    .map((node) => streams.get(node.id));

  return outputStreams.length === 1 ? outputStreams[0] : merge(...outputStreams);
}

module.exports = {
  validateGraph,
  validateNodeConfig,
  validateRuleDefinition,
  topologicalSort,
  compileGraph,
  compileGraphToStream,
};
