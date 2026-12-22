import net from 'node:net';

// A block rule with "not in A" followed by "not in B" rejects both sets.
// Instead divide the source IP space itself into two disjoint partitions.
export function partition(ranges) {
  const addresses = ranges.map((cidr) => (net.isIPv4(cidr.split('/')[0]) ? cidr.replace(/\/32$/, '') : cidr));
  if (addresses.join(' ').length <= 3600) return [{ addresses }];
  if (ranges.some((cidr) => !net.isIPv4(cidr.split('/')[0]) || Number(cidr.split('/')[1]) < 8)) {
    throw new Error('Cannot partition this feed at /8 boundaries. Use a Cloudflare account IP list.');
  }
  let best;
  for (let i = 1; i < 256; i++) {
    const left = addresses.filter((ip) => parseInt(ip, 10) < i);
    const right = addresses.filter((ip) => parseInt(ip, 10) >= i);
    const length = Math.max(left.join(' ').length, right.join(' ').length);
    if (!best || length < best.length) best = { left, right, length, split: i };
  }
  // Express [0, split) as an exact union of CIDRs over the first octet.
  const prefixes = [];
  let start = 0;
  for (let bit = 7; bit >= 0; bit--) {
    const size = 2 ** bit;
    if (best.split & size) {
      prefixes.push(start + '.0.0.0/' + (8 - bit));
      start += size;
    }
  }
  return [
    { prefixes, addresses: best.left },
    { prefixes, invert: true, addresses: best.right },
  ];
}

export function buildRules(config) {
  if (!config.egress) throw new Error('Cloudflare proxy mode required.');
  const host = config.security.expectedPublicHost.toLowerCase();
  const enabled = [...config.enabledProviders.keys()];
  const route = (p) => 'starts_with(http.request.uri.path, "/' + p + '/")';
  const unknown = 'not (' + enabled.map(route).join(' or ') + ')';
  const rules = [];
  for (const name of enabled) {
    for (const [index, bucket] of partition(config.egress[name]).entries()) {
      const parts = [route(name)];
      if (bucket.prefixes) {
        parts.push((bucket.invert ? 'not ' : '') + '(ip.src in {' + bucket.prefixes.join(' ') + '})');
      }
      parts.push('not (ip.src in {' + bucket.addresses.join(' ') + '})');
      const fallback = rules.length ? '' : unknown + ' or ';
      const expression = '(http.host eq "' + host + '" and (' + fallback + '(' + parts.join(' and ') + ')))';
      if (expression.length > 4096 || !bucket.addresses.length) throw new Error('WAF expression limit exceeded.');
      rules.push({
        description: 'mcp-cloud-bridge ' + host + ' ' + name + ' ' + (index + 1),
        action: 'block',
        expression,
        enabled: true,
      });
    }
  }
  return rules;
}
