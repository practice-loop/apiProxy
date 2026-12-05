import { defineRailway, github, preserve, project, service, volume } from 'railway/iac';

// Optional CLI path: `railway config apply` after `railway login && railway link`.
// One-click deploys do not need this file; Railway does not read .railway/ during deploys.
// Defaults: admin/123456, master key generated in /app/data, clients use console keys.
export default defineRailway(() => {
  const data = volume('relay-data', { sizeMB: 512 });
  const gateway = service('relay', {
    source: github('practice-loop/apiProxy', { branch: 'main' }),
    build: { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile' },
    deploy: { restartPolicyType: 'ON_FAILURE', restartPolicyMaxRetries: 3 },
    healthcheck: '/healthz',
    healthcheckTimeout: 60,
    replicas: 1,
    volumeMounts: { '/app/data': data },
    env: {
      NODE_ENV: 'production',
      HOST: '0.0.0.0',
      DATABASE_PATH: '/app/data/gateway.db',
      MASTER_KEY_FILE: '/app/data/gateway.db.master-key',
      ADMIN_API_KEY: '123456',
      PROXY_API_KEY: preserve(),
      MASTER_KEY: preserve(),
      UPSTREAM_TIMEOUT_MS: '120000',
      MAX_BODY_BYTES: '8388608',
      REQUEST_LOG_RETENTION_DAYS: '30'
    }
  });
  return project('relay', { resources: [gateway, data] });
});
