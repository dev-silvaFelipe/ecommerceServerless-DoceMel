const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function createConfigSource({ userPoolId, userPoolClientId, region }) {
  for (const [name, value] of Object.entries({ userPoolId, userPoolClientId, region })) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new TypeError(`${name} é obrigatório para configurar a autenticação.`);
    }
  }

  const config = {
    userPoolId: userPoolId.trim(),
    userPoolClientId: userPoolClientId.trim(),
    region: region.trim(),
  };

  return `window.DOCE_MEL_AUTH_CONFIG = Object.freeze(${JSON.stringify(config, null, 2)});\n`;
}

function parseArgs(args) {
  const options = {
    write: false,
    stackName: process.env.AUTH_CONFIG_STACK || 'InfraStack',
    region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
    profile: process.env.AWS_PROFILE || '',
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--write') {
      options.write = true;
      continue;
    }

    const optionNames = new Map([
      ['--stack', 'stackName'],
      ['--region', 'region'],
      ['--profile', 'profile'],
    ]);
    const optionName = optionNames.get(arg);
    if (!optionName || !args[index + 1] || args[index + 1].startsWith('--')) {
      throw new Error('Uso: node scripts/sync-auth-config.js [--stack NOME] [--region REGIÃO] [--profile PERFIL] [--write]');
    }
    options[optionName] = args[index + 1];
    index += 1;
  }

  return options;
}

function readStackOutputs({ stackName, region, profile, awsCli = 'aws' }) {
  const args = [
    'cloudformation',
    'describe-stacks',
    '--stack-name',
    stackName,
    '--region',
    region,
    '--query',
    'Stacks[0].Outputs',
    '--output',
    'json',
  ];
  if (profile) {
    args.push('--profile', profile);
  }

  const output = execFileSync(awsCli, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const outputs = JSON.parse(output);
  const values = Object.fromEntries(
    (Array.isArray(outputs) ? outputs : []).map(({ OutputKey, OutputValue }) => [
      OutputKey,
      OutputValue,
    ])
  );

  return {
    userPoolId: values.CognitoUserPoolId,
    userPoolClientId: values.CognitoClientId,
  };
}

function syncAuthConfig(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  const outputs = readStackOutputs(options);
  const source = createConfigSource({
    ...outputs,
    region: options.region,
  });

  if (!options.write) {
    console.log(source);
    console.log('Simulação: use --write para atualizar js/auth-config.js.');
    return source;
  }

  const configPath = path.join(
    __dirname,
    '..',
    'e-commerce-Sorveteria',
    'js',
    'auth-config.js'
  );
  fs.writeFileSync(configPath, source, 'utf8');
  console.log(`Configuração pública do Cognito gravada em ${configPath}.`);
  return source;
}

if (require.main === module) {
  try {
    syncAuthConfig();
  } catch (error) {
    console.error('Não foi possível sincronizar a configuração do Cognito:', error?.message);
    if (error?.stderr) {
      console.error(String(error.stderr).trim());
    }
    process.exitCode = 1;
  }
}

module.exports = {
  createConfigSource,
  parseArgs,
  readStackOutputs,
  syncAuthConfig,
};
