import {
  BinaryOperationNode,
  FunctionNode,
  OperationNodeTransformer,
  OperatorNode,
  PrimitiveValueListNode,
  ValueNode,
  type KyselyPlugin,
  type QueryId,
} from "kysely";

const operatorOf = (node: BinaryOperationNode) =>
  OperatorNode.is(node.operator) ? node.operator.operator : null;

// "= null" matches nothing in SQL. Every caller means "is null".
const compareNull = (node: BinaryOperationNode, operator: string | null) => {
  if (!ValueNode.is(node.rightOperand) || node.rightOperand.value !== null)
    return node;
  const is = ({ "=": "is", "!=": "is not", "<>": "is not" } as const)[
    operator ?? ""
  ];
  return is
    ? BinaryOperationNode.create(
        node.leftOperand,
        OperatorNode.create(is),
        ValueNode.createImmediate(null),
      )
    : node;
};

// A list goes to PostgreSQL as one array. Spelled out, an empty list is a
// syntax error and a query can carry only 65,535 values.
const compareList = (node: BinaryOperationNode, operator: string | null) => {
  if (!PrimitiveValueListNode.is(node.rightOperand)) return node;
  const list = ValueNode.create(node.rightOperand.values);
  if (operator === "in")
    return BinaryOperationNode.create(
      node.leftOperand,
      OperatorNode.create("="),
      FunctionNode.create("any", [list]),
    );
  if (operator === "not in")
    return BinaryOperationNode.create(
      node.leftOperand,
      OperatorNode.create("<>"),
      FunctionNode.create("all", [list]),
    );
  return node;
};

class SafeFilterTransformer extends OperationNodeTransformer {
  protected override transformBinaryOperation(
    node: BinaryOperationNode,
    queryId?: QueryId,
  ) {
    const inner = super.transformBinaryOperation(node, queryId);
    const operator = operatorOf(inner);
    return compareList(compareNull(inner, operator), operator);
  }
}

const transformer = new SafeFilterTransformer();

/** Makes filters on `null` and on lists of any length do what they say. */
export const safeFilters: KyselyPlugin = {
  transformQuery: ({ node, queryId }) =>
    transformer.transformNode(node, queryId),
  transformResult: async ({ result }) => result,
};
