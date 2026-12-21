const fs = require('node:fs');
const path = require('node:path');

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');

const {
    DynamoDBDocumentClient,
    PutCommand
} = require('@aws-sdk/lib-dynamodb');


// Nome da tabela recebido por variável de ambiente
const tableName = process.env.PRODUCTS_TABLE;


// Caminho do arquivo JSON original
const productsPath = path.resolve(
    __dirname,
    '../../e-commerce-Sorveteria/products.json'
);


// Cliente do DynamoDB
const client = new DynamoDBClient({});

const dynamo = DynamoDBDocumentClient.from(client);


async function importProducts() {

    if (!tableName) {
        throw new Error(
            'Defina a variável PRODUCTS_TABLE antes de executar.'
        );
    }

    // Lendo o arquivo JSON
    const file = fs.readFileSync(productsPath, 'utf8');

    const products = JSON.parse(file);

    if (!Array.isArray(products)) {
        throw new Error('O arquivo de produtos deve conter uma lista.');
    }

    const ids = new Set();

    console.log(`Iniciando importação de ${products.length} produtos...`);


    // Percorrendo os produtos
    for (const product of products) {

        // Validando os dados antes de enviar
        if (
            !Number.isInteger(product.id) ||
            typeof product.nome !== 'string' ||
            typeof product.categoria !== 'string' ||
            typeof product.preco !== 'number' ||
            !Number.isFinite(product.preco) ||
            typeof product.imagem !== 'string' ||
            typeof product.descricao !== 'string' ||
            typeof product.disponivel !== 'boolean' ||
            !Array.isArray(product.ingredientesConhecidos) ||
            !product.ingredientesConhecidos.every((ingredient) => typeof ingredient === 'string') ||
            !['revisar', 'confirmado'].includes(product.ingredientesStatus) ||
            typeof product.dataAtualizacao !== 'string'
        ) {
            throw new Error(
                `Dados inválidos no produto: ${product.nome || product.id}`
            );
        }

        if (ids.has(product.id)) {
            throw new Error(`ID duplicado: ${product.id}`);
        }

        ids.add(product.id);


        // Salvando no DynamoDB
        await dynamo.send(
            new PutCommand({
                TableName: tableName,

                Item: {
                    id: product.id,
                    nome: product.nome,
                    categoria: product.categoria,
                    preco: product.preco,
                    imagem: product.imagem,
                    descricao: product.descricao,
                    disponivel: product.disponivel,
                    ingredientesConhecidos: product.ingredientesConhecidos,
                    ingredientesStatus: product.ingredientesStatus,
                    descricaoEnriquecida: product.descricaoEnriquecida ?? null,
                    palavrasChave: product.palavrasChave ?? [],
                    sinonimosBusca: product.sinonimosBusca ?? [],
                    ocasioesSugestivas: product.ocasioesSugestivas ?? [],
                    dataAtualizacao: product.dataAtualizacao
                }
            })
        );

        console.log(`Produto cadastrado: ${product.nome}`);
    }


    console.log('\nImportação concluída!');
    console.log(`Total de produtos: ${products.length}`);
}


importProducts().catch((error) => {

    console.error('Erro na importação:', error);

    process.exitCode = 1;

});