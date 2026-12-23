import { module, test } from 'qunit';
import { render, find } from '@lifeart/gxt/test-utils';
import { NS_HTML, NS_MATHML, NS_SVG } from '@/core/namespaces';

module('Integration | Interal | mathml', function () {
  test('it render math tags with proper namespace', async function (assert) {
    await render(
      <template>
        <p>
          The fraction
          <math>
            <mfrac>
              <mn>1</mn>
              <mn>3</mn>
            </mfrac>
          </math>
          is not a decimal number.
        </p>
      </template>,
    );
    assert.equal(
      find('math').namespaceURI,
      NS_MATHML,
      '<math> tag has mathml namespace',
    );
    assert.equal(
      find('mfrac').namespaceURI,
      NS_MATHML,
      '<mfrac> tag has mathml namespace',
    );
  });

  test('the children of a text element follow the HTML rules', async function (assert) {
    await render(
      <template>
        <math>
          <mtext>
            <b id='bold'>x</b>
            <svg id='icon'><circle id='circle' /></svg>
          </mtext>
          <mrow><svg id='in-row'></svg></mrow>
        </math>
      </template>,
    );
    assert.equal(find('mtext').namespaceURI, NS_MATHML, '<mtext> is MathML');
    assert.equal(find('#bold').namespaceURI, NS_HTML, '<b> in <mtext> is HTML');
    assert.equal(find('#icon').namespaceURI, NS_SVG, '<svg> in <mtext> is SVG');
    assert.equal(find('#circle').namespaceURI, NS_SVG, 'its children are SVG');
    assert.equal(
      find('#in-row').namespaceURI,
      NS_MATHML,
      '<svg> in another MathML element is MathML',
    );
  });
});
