import { defineRailway, github, preserve, project, service, volume } from 'railway/iac';

// Secrets are entered/generated in Railway and kept there by preserve().
export default defineRailway(() => {
  const data = volume('relay-data', { sizeMB: 1024 });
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
      RAILWAY_RUN_UID: '0',
      ADMIN_API_KEY: preserve(),
      PROXY_API_KEY: preserve(),
      MASTER_KEY: preserve(),
      UPSTREAM_TIMEOUT_MS: '120000',
      MAX_BODY_BYTES: '8388608'
    }
  });
  return project('relay', { resources: [gateway, data] });
});
