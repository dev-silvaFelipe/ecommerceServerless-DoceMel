import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigatewayv2';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';
import * as path from 'path';

export interface FrontendHostingProps {
  httpApi: apigateway.HttpApi;
}

/**
 * Gerencia a hospedagem estática privada no S3, a distribuição CloudFront com OAC
 * e o roteamento de `/api/*` para o HTTP API Gateway sem cache.
 */
export class FrontendHostingResources {
  public readonly websiteBucket: s3.Bucket;
  public readonly distribution: cloudfront.Distribution;

  constructor(
    private readonly scope: Construct,
    private readonly props: FrontendHostingProps
  ) {
    this.websiteBucket = new s3.Bucket(this.scope, 'WebsiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // Extrai o hostname (sem https://) do endpoint do HTTP API
    const apiDomainName = cdk.Fn.select(2, cdk.Fn.split('/', this.props.httpApi.apiEndpoint));

    const apiOrigin = new origins.HttpOrigin(apiDomainName, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
    });

    this.distribution = new cloudfront.Distribution(this.scope, 'WebsiteDistribution', {
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.websiteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        compress: true,
      },
      additionalBehaviors: {
        '/api/*': {
          origin: apiOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          compress: true,
        },
      },
    });

    new s3deploy.BucketDeployment(this.scope, 'DeployWebsite', {
      sources: [
        s3deploy.Source.asset(path.join(__dirname, '../../e-commerce-Sorveteria'), {
          exclude: ['**/node_modules/**', '**/.git/**', '**/.DS_Store', 'auth/callback.html'],
        }),
      ],
      destinationBucket: this.websiteBucket,
      distribution: this.distribution,
      distributionPaths: ['/*'],
      retainOnDelete: true,
    });
  }

  /**
   * Registra os Outputs relacionados à URL da loja e ao bucket S3.
   */
  public registerOutputs(): void {
    new cdk.CfnOutput(this.scope, 'WebsiteURL', {
      value: `https://${this.distribution.distributionDomainName}`,
      description: 'URL HTTPS da loja Doce Mel via CloudFront',
    });

    new cdk.CfnOutput(this.scope, 'ProductsCloudFrontAPI', {
      value: `https://${this.distribution.distributionDomainName}/api/products`,
      description: 'Endpoint da API de produtos via CloudFront (mesma origem)',
    });

    new cdk.CfnOutput(this.scope, 'ProductsDirectAPI', {
      value: `${this.props.httpApi.apiEndpoint}/api/products`,
      description: 'Endpoint direto do API Gateway para testes',
    });

    new cdk.CfnOutput(this.scope, 'WebsiteBucketName', {
      value: this.websiteBucket.bucketName,
    });
  }
}

