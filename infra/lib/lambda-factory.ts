import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import { Construct } from 'constructs';
import * as path from 'path';

export interface CreateNodeLambdaOptions {
  /** Identificador lógico do recurso na stack. */
  id: string;
  /** Caminho relativo a partir da pasta `backend/` até o arquivo de entrada da função. */
  backendEntry: string;
  /** Variáveis de ambiente da função Lambda. */
  environment?: Record<string, string>;
  /** Tempo limite de execução (padrão: 10 segundos). */
  timeout?: cdk.Duration;
  /** Memória alocada em MB (padrão: 256 MB). */
  memorySize?: number;
}

/**
 * Fábrica responsável por padronizar a criação de funções Lambda Node.js 24 com bundling esbuild.
 */
export class LambdaFactory {
  private readonly backendRoot: string;
  private readonly depsLockFilePath: string;

  constructor(private readonly scope: Construct) {
    this.backendRoot = path.join(__dirname, '../../backend');
    this.depsLockFilePath = path.join(this.backendRoot, 'package-lock.json');
  }

  /**
   * Cria uma `NodejsFunction` com runtime Node.js 24, bundling das dependências e padrões de execução.
   */
  public createNodeFunction(options: CreateNodeLambdaOptions): nodejs.NodejsFunction {
    return new nodejs.NodejsFunction(this.scope, options.id, {
      entry: path.join(this.backendRoot, options.backendEntry),
      depsLockFilePath: this.depsLockFilePath,
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: 'handler',
      timeout: options.timeout ?? cdk.Duration.seconds(10),
      memorySize: options.memorySize ?? 256,
      environment: options.environment,
      bundling: {
        bundleAwsSDK: true,
      },
    });
  }
}

