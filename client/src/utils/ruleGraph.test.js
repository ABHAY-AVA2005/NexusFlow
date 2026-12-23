import { describe, expect, it } from 'vitest';
import {
  createDefaultStarterGraph,
  flowGraphToRulePayload,
  isFiniteConfigNumber,
  ruleToFlowGraph,
  sanitizeNodeConfig,
  summarizeNodeConfig,
  validateNodeConfig,
  validateRuleGraph
} from './ruleGraph';

const makeValidGraph = (overrides = {}) => ({
  graphId: 'furnace-overheat-01',
  name: 'Furnace Overheat Rule',
  nodes: [
    {
      id: 'source-1',
      type: 'source',
      position: { x: 60, y: 120 },
      data: { label: 'Telemetry Source', config: { field: 'temperature' } }
    },
    {
      id: 'filter-1',
      type: 'filter',
      position: { x: 300, y: 120 },
      data: { label: 'Range Filter', config: { field: 'temperature', minimum: 40, maximum: 200 } }
    },
    {
      id: 'action-1',
      type: 'action',
      position: { x: 560, y: 120 },
      data: {
        label: 'Alert Action',
        config: {
          field: 'temperature',
          threshold: 85,
          severity: 'critical',
          message: 'High temperature'
        }
      }
    }
  ],
  edges: [
    { id: 'e-1', source: 'source-1', target: 'filter-1' },
    { id: 'e-2', source: 'filter-1', target: 'action-1' }
  ],
  ...overrides
});

describe('ruleGraph validation and mapping utilities', () => {
  it('validates a well-formed Source -> Filter -> Action graph', () => {
    const result = validateRuleGraph(makeValidGraph());
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('rejects missing graphId, spaces in graphId, and empty name', () => {
    const missing = validateRuleGraph(makeValidGraph({ graphId: '   ', name: '' }));
    expect(missing.valid).toBe(false);
    expect(missing.errors).toContain('Graph ID is required.');
    expect(missing.errors).toContain('Rule name is required.');

    const spaced = validateRuleGraph(makeValidGraph({ graphId: 'bad id' }));
    expect(spaced.valid).toBe(false);
    expect(spaced.errors.some((e) => e.includes('cannot contain spaces'))).toBe(true);
  });

  it('rejects empty nodes array and duplicate node IDs', () => {
    const empty = validateRuleGraph(makeValidGraph({ nodes: [], edges: [] }));
    expect(empty.valid).toBe(false);
    expect(empty.errors).toContain('Rule must contain at least one node on the canvas.');

    const dup = validateRuleGraph(
      makeValidGraph({
        nodes: [
          { id: 'node-1', type: 'source', data: { config: {} } },
          { id: 'node-1', type: 'action', data: { config: { field: 'temperature', threshold: 90 } } }
        ],
        edges: []
      })
    );
    expect(dup.valid).toBe(false);
    expect(dup.errors.some((e) => e.includes('Duplicate node ID detected: node-1'))).toBe(true);
  });

  it('requires at least one source node and at least one action node', () => {
    const noSource = validateRuleGraph(
      makeValidGraph({
        nodes: [
          { id: 'filter-1', type: 'filter', data: { config: { field: 'temperature', minimum: 10 } } },
          { id: 'action-1', type: 'action', data: { config: { field: 'temperature', threshold: 90 } } }
        ],
        edges: [{ id: 'e-1', source: 'filter-1', target: 'action-1' }]
      })
    );
    expect(noSource.valid).toBe(false);
    expect(noSource.errors).toContain('Rule must include at least one Source node.');

    const noAction = validateRuleGraph(
      makeValidGraph({
        nodes: [
          { id: 'source-1', type: 'source', data: { config: {} } },
          { id: 'filter-1', type: 'filter', data: { config: { field: 'temperature', minimum: 10 } } }
        ],
        edges: [{ id: 'e-1', source: 'source-1', target: 'filter-1' }]
      })
    );
    expect(noAction.valid).toBe(false);
    expect(noAction.errors).toContain('Rule must include at least one Action node.');
  });

  it('rejects incoming connections to source nodes and disconnected non-source nodes', () => {
    const sourceWithIncoming = validateRuleGraph(
      makeValidGraph({
        nodes: [
          { id: 'source-1', type: 'source', data: { config: {} } },
          { id: 'math-1', type: 'math', data: { config: { field: 'temperature', factor: 2 } } },
          { id: 'action-1', type: 'action', data: { config: { field: 'temperature', threshold: 80 } } }
        ],
        edges: [
          { id: 'e-1', source: 'math-1', target: 'source-1' },
          { id: 'e-2', source: 'source-1', target: 'action-1' }
        ]
      })
    );
    expect(sourceWithIncoming.valid).toBe(false);
    expect(sourceWithIncoming.errors.some((e) => e.includes('cannot have incoming connections'))).toBe(true);

    const disconnectedAction = validateRuleGraph(
      makeValidGraph({
        edges: [{ id: 'e-1', source: 'source-1', target: 'filter-1' }]
      })
    );
    expect(disconnectedAction.valid).toBe(false);
    expect(disconnectedAction.errors.some((e) => e.includes('has no incoming connection'))).toBe(true);
  });

  it('rejects invalid edge endpoints, self-loops, duplicates, and cycles', () => {
    const missingRef = validateRuleGraph(
      makeValidGraph({
        edges: [
          { id: 'e-1', source: 'source-1', target: 'ghost-node' },
          { id: 'e-2', source: 'source-1', target: 'filter-1' },
          { id: 'e-3', source: 'filter-1', target: 'action-1' }
        ]
      })
    );
    expect(missingRef.valid).toBe(false);
    expect(missingRef.errors.some((e) => e.includes('missing target node "ghost-node"'))).toBe(true);

    const selfLoop = validateRuleGraph(
      makeValidGraph({
        edges: [
          { id: 'e-1', source: 'source-1', target: 'filter-1' },
          { id: 'e-2', source: 'filter-1', target: 'filter-1' },
          { id: 'e-3', source: 'filter-1', target: 'action-1' }
        ]
      })
    );
    expect(selfLoop.valid).toBe(false);
    expect(selfLoop.errors.some((e) => e.includes('cannot connect to itself'))).toBe(true);

    const duplicateEdge = validateRuleGraph(
      makeValidGraph({
        edges: [
          { id: 'e-1', source: 'source-1', target: 'filter-1' },
          { id: 'e-1b', source: 'source-1', target: 'filter-1' },
          { id: 'e-2', source: 'filter-1', target: 'action-1' }
        ]
      })
    );
    expect(duplicateEdge.valid).toBe(false);
    expect(duplicateEdge.errors.some((e) => e.includes('Duplicate connection'))).toBe(true);

    const cycle = validateRuleGraph(
      makeValidGraph({
        edges: [
          { id: 'e-1', source: 'source-1', target: 'filter-1' },
          { id: 'e-2', source: 'filter-1', target: 'action-1' },
          { id: 'e-3', source: 'action-1', target: 'filter-1' }
        ]
      })
    );
    expect(cycle.valid).toBe(false);
    expect(cycle.errors.some((e) => e.includes('Graph contains a cycle'))).toBe(true);
  });

  it('validates node configurations and rejects invalid types or numeric inputs', () => {
    expect(isFiniteConfigNumber(42)).toBe(true);
    expect(isFiniteConfigNumber('3.14')).toBe(true);
    expect(isFiniteConfigNumber('')).toBe(false);
    expect(isFiniteConfigNumber(null)).toBe(false);
    expect(isFiniteConfigNumber(Infinity)).toBe(false);
    expect(isFiniteConfigNumber(true)).toBe(false);

    expect(validateNodeConfig('n1', 'unknown', {})[0]).toContain('unsupported type');
    expect(validateNodeConfig('m1', 'math', { field: '' })).toContain('Field is required.');
    expect(validateNodeConfig('m1', 'math', { field: 'temperature', factor: 'abc' })).toContain(
      'Factor must be a finite number.'
    );
    expect(
      validateNodeConfig('f1', 'filter', { field: 'temperature', minimum: 120, maximum: 50 })
    ).toContain('Minimum cannot be greater than Maximum.');
    expect(
      validateNodeConfig('a1', 'action', { field: 'temperature', threshold: 'NaN', severity: 'urgent' })
    ).toEqual(['Threshold must be a finite number.', 'Severity must be info, warning, or critical.']);
  });

  it('sanitizes and summarizes node configs accurately', () => {
    expect(sanitizeNodeConfig('source', { field: '  temperature ' })).toEqual({ field: 'temperature' });
    expect(sanitizeNodeConfig('source', { field: '' })).toEqual({});
    expect(sanitizeNodeConfig('math', { field: 'pressure', factor: '1.5' })).toEqual({
      field: 'pressure',
      factor: 1.5
    });
    expect(sanitizeNodeConfig('filter', { field: 'vibration', minimum: '0.1', maximum: '' })).toEqual({
      field: 'vibration',
      minimum: 0.1
    });
    expect(
      sanitizeNodeConfig('action', {
        field: 'temperature',
        threshold: '90',
        severity: 'invalid',
        message: '  Overheat  '
      })
    ).toEqual({
      field: 'temperature',
      threshold: 90,
      severity: 'warning',
      message: 'Overheat'
    });

    expect(summarizeNodeConfig('math', { field: 'temperature', factor: 2 })).toBe('temperature × 2');
    expect(summarizeNodeConfig('filter', { field: 'temperature', minimum: 10 })).toBe('temperature in [10, +∞]');
    expect(summarizeNodeConfig('action', { field: 'temperature', threshold: 85, severity: 'critical' })).toBe(
      'CRITICAL: temperature ≥ 85'
    );
  });

  it('maps React Flow graph state to backend Rule payload and strips transient UI properties', () => {
    const starter = createDefaultStarterGraph();
    const payload = flowGraphToRulePayload({
      graphId: '  starter-rule  ',
      name: '  Starter Rule ',
      description: '  Desc ',
      scope: { deviceId: '', deviceType: 'furnace', location: '' },
      nodes: starter.nodes.map((n) => ({
        ...n,
        selected: true,
        position: { x: n.position.x + 0.4, y: n.position.y + 0.6 },
        data: { ...n.data, readOnly: false, onDeleteNode: () => {} }
      })),
      edges: starter.edges
    });

    expect(payload.graphId).toBe('starter-rule');
    expect(payload.name).toBe('Starter Rule');
    expect(payload.description).toBe('Desc');
    expect(payload.scope).toEqual({ deviceId: 'all', deviceType: 'furnace', location: 'all' });
    expect(payload.nodes[0]).toEqual({
      id: 'source-1',
      type: 'source',
      config: { field: 'temperature' },
      position: { x: 60, y: 121 },
      data: { label: 'Telemetry Source' }
    });
    expect(payload.nodes[0].data.onDeleteNode).toBeUndefined();
    expect(payload.nodes[0].selected).toBeUndefined();
  });

  it('maps backend Rule document to React Flow graph and auto-layouts nodes missing positions', () => {
    const flow = ruleToFlowGraph({
      graphId: 'api-rule',
      name: 'API Created Rule',
      nodes: [
        { id: 'src-1', type: 'source', config: {} },
        { id: 'flt-1', type: 'filter', config: { field: 'temperature', minimum: 50 } },
        { id: 'act-1', type: 'action', config: { field: 'temperature', threshold: 90 } }
      ],
      edges: [
        { source: 'src-1', target: 'flt-1' },
        { source: 'flt-1', target: 'act-1' }
      ]
    });

    expect(flow.nodes).toHaveLength(3);
    expect(flow.nodes[0].position.x).toBeLessThan(flow.nodes[1].position.x);
    expect(flow.nodes[1].position.x).toBeLessThan(flow.nodes[2].position.x);
    expect(flow.nodes[0].data.label).toBe('Telemetry Source');
    expect(flow.edges[0].id).toBe('edge-src-1-flt-1-0');
    expect(flow.edges[0].type).toBe('smoothstep');
  });

  it('rejects null numeric configs and negative cooldownMs for backend parity', () => {
    expect(validateNodeConfig('m1', 'math', { field: 'temperature', factor: null })).toContain(
      'Factor must be a finite number.'
    );
    expect(validateNodeConfig('a1', 'action', { field: 'temperature', threshold: null })).toContain(
      'Threshold must be a finite number.'
    );
    expect(validateNodeConfig('a1', 'action', { field: 'temperature', cooldownMs: -10 })).toContain(
      'Cooldown must be a non-negative finite number.'
    );
    expect(validateNodeConfig('a1', 'action', { field: 'temperature', cooldownMs: 5000 })).toEqual([]);
  });
});
