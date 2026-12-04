import * as cdk from 'aws-cdk-lib';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { Construct } from 'constructs';

export interface CognitoAuthProps {
  /** Mantido opcional por compatibilidade de assinatura. */
  distributionDomainName?: string;
  account: string;
  region: string;
}

/**
 * Gerencia o Amazon Cognito User Pool, App Client público (SRP para Amplify Auth v6),
 * Grupo STORE_STAFF e o JWT Authorizer reutilizado pelas rotas protegidas.
 */
export class CognitoAuthResources {
  public static readonly STAFF_GROUP_NAME = 'STORE_STAFF';

  public readonly userPool: cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly staffGroup: cognito.UserPoolGroup;
  public readonly jwtAuthorizer: HttpJwtAuthorizer;

  constructor(
    private readonly scope: Construct,
    private readonly props: CognitoAuthProps
  ) {
    // Mantém exatamente os atributos e ID lógico originais do User Pool já implantado
    this.userPool = new cognito.UserPool(this.scope, 'CustomerUserPool', {
      userPoolName: 'DoceMelCustomers',
      selfSignUpEnabled: true,
      signInAliases: {
        email: true,
        username: false,
      },
      autoVerify: {
        email: true,
      },
      standardAttributes: {
        email: {
          required: true,
          mutable: true,
        },
      },
      passwordPolicy: {
        minLength: 8,
        requireDigits: true,
        requireLowercase: true,
        requireUppercase: true,
        requireSymbols: false,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // Cliente público para Amplify Auth v6 no navegador usando SRP (sem Client Secret)
    this.userPoolClient = this.userPool.addClient('DoceMelWebClient', {
      userPoolClientName: 'doce-mel-web',
      generateSecret: false,
      authFlows: {
        userSrp: true,
      },
      accessTokenValidity: cdk.Duration.minutes(60),
      idTokenValidity: cdk.Duration.minutes(60),
      refreshTokenValidity: cdk.Duration.days(7),
      preventUserExistenceErrors: true,
    });
    this.userPoolClient.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    // Grupo administrativo de funcionários da sorveteria (cadastro público não tem acesso a este grupo)
    this.staffGroup = new cognito.UserPoolGroup(this.scope, 'StoreStaffGroup', {
      userPool: this.userPool,
      groupName: CognitoAuthResources.STAFF_GROUP_NAME,
      description: 'Funcionários da sorveteria Doce Mel autorizados a acessar o painel administrativo',
      precedence: 1,
    });
    this.staffGroup.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    this.jwtAuthorizer = new HttpJwtAuthorizer(
      'DoceMelJwtAuthorizer',
      this.userPool.userPoolProviderUrl,
      {
        jwtAudience: [this.userPoolClient.userPoolClientId],
      }
    );
  }

  /**
   * Variáveis de ambiente compartilhadas com Lambdas protegidas para validação estrita de Access Token.
   */
  public get lambdaAuthEnvironment(): Record<string, string> {
    return {
      COGNITO_ISSUER: this.userPool.userPoolProviderUrl,
      COGNITO_CLIENT_ID: this.userPoolClient.userPoolClientId,
    };
  }

  /**
   * Registra os Outputs do Cognito no CloudFormation.
   */
  public registerOutputs(): void {
    new cdk.CfnOutput(this.scope, 'CognitoUserPoolId', {
      value: this.userPool.userPoolId,
    });

    new cdk.CfnOutput(this.scope, 'CognitoClientId', {
      value: this.userPoolClient.userPoolClientId,
    });

    new cdk.CfnOutput(this.scope, 'CognitoIssuer', {
      value: this.userPool.userPoolProviderUrl,
    });

    new cdk.CfnOutput(this.scope, 'CognitoStaffGroupName', {
      value: CognitoAuthResources.STAFF_GROUP_NAME,
    });
  }
}
