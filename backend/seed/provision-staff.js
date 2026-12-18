/**
 * Script administrativo para provisionar uma conta inicial de funcionário
 * ou promover um usuário existente para o grupo STORE_STAFF no Amazon Cognito.
 *
 * Pré-requisitos de segurança:
 * - Credenciais AWS configuradas localmente (AWS CLI / SSO / IAM Role) com permissão
 *   cognito-idp:AdminCreateUser e cognito-idp:AdminAddUserToGroup no User Pool.
 * - Nenhuma senha ou credencial é armazenada no código-fonte.
 *
 * Uso (PowerShell):
 *   $env:USER_POOL_ID = "<CognitoUserPoolId>"
 *   $env:STAFF_EMAIL = "SUBSTITUA_PELO_EMAIL_DO_FUNCIONARIO"
 *   $env:STAFF_NAME = "Gerente Doce Mel"
 *   node seed/provision-staff.js
 */

const {
  CognitoIdentityProviderClient,
  AdminCreateUserCommand,
  AdminAddUserToGroupCommand,
} = require('@aws-sdk/client-cognito-identity-provider');

const STAFF_GROUP_NAME = 'STORE_STAFF';

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

async function provisionStaffUser() {
  const userPoolId = (process.env.USER_POOL_ID || '').trim();
  const staffEmail = (process.env.STAFF_EMAIL || '').trim().toLowerCase();
  const staffName = (process.env.STAFF_NAME || '').trim();
  const tempPassword = process.env.STAFF_TEMP_PASSWORD || undefined;
  const region = (process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1').trim();

  if (!userPoolId) {
    console.error('Erro: informe a variável de ambiente USER_POOL_ID.');
    process.exitCode = 1;
    return;
  }

  if (!isValidEmail(staffEmail)) {
    console.error('Erro: informe um e-mail válido na variável de ambiente STAFF_EMAIL.');
    process.exitCode = 1;
    return;
  }

  const client = new CognitoIdentityProviderClient({ region });

  const userAttributes = [
    { Name: 'email', Value: staffEmail },
    { Name: 'email_verified', Value: 'true' },
  ];

  if (staffName) {
    userAttributes.push({ Name: 'name', Value: staffName });
  }

  let username = staffEmail;

  try {
    const createCommand = new AdminCreateUserCommand({
      UserPoolId: userPoolId,
      Username: staffEmail,
      UserAttributes: userAttributes,
      DesiredDeliveryMediums: ['EMAIL'],
      ...(tempPassword ? { TemporaryPassword: tempPassword } : {}),
    });

    const createResult = await client.send(createCommand);
    username = createResult?.User?.Username || staffEmail;
    console.log(`Usuário criado no Cognito com sucesso (username: ${username}).`);
  } catch (error) {
    if (error?.name === 'UsernameExistsException') {
      console.log(`Usuário já existente no Cognito (${staffEmail}). Vinculando ao grupo ${STAFF_GROUP_NAME}...`);
    } else {
      console.error('Falha ao criar usuário no Cognito:', error?.name || error?.message);
      process.exitCode = 1;
      return;
    }
  }

  try {
    await client.send(
      new AdminAddUserToGroupCommand({
        UserPoolId: userPoolId,
        Username: username,
        GroupName: STAFF_GROUP_NAME,
      })
    );

    console.log(`Usuário ${staffEmail} adicionado ao grupo ${STAFF_GROUP_NAME} com sucesso.`);
  } catch (error) {
    console.error(
      `Falha ao adicionar usuário ao grupo ${STAFF_GROUP_NAME}:`,
      error?.name || error?.message
    );
    process.exitCode = 1;
  }
}

provisionStaffUser();
