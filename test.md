## Test

$$
x = y
$$


```python
import matplotlib.pyplot as plt
import numpy as np

hello = "persistant?"

f = lambda x: x**2
y = f(np.linspace(0, 1, 100))

plt.plot(y)
plt.title("test plot")
plt.show()
```
<!-- notebook-status: ok (0.6s) -->
<!-- notebook-output -->
![](/home/ellioth/.local/share/nvim/notebook/session-848af166ca24/e24535e3cf9c-1.png)
<!-- /notebook-output -->
<!-- notebook-stdout -->
![answer]
```text
hello
```
<!-- /notebook-stdout -->

```python
print(hello)

from scipy.stats import beta

a, b = 2.0, 5.0
data = beta.rvs(a, b, size=1000, random_state=42)

plt.hist(data, bins=30, density=True, alpha=0.6, color='skyblue', edgecolor='black', label='Data')

x = np.linspace(0, 1, 100)
plt.plot(x, beta.pdf(x, a, b), 'r-', lw=2, label='True PDF')

plt.title("Normalized Histogram with Theoretical Curve")
plt.xlabel("Value")
plt.ylabel("Density")
plt.legend()
plt.show()

```
<!-- notebook-status: ok (1.1s) -->
<!-- notebook-output -->
![](/home/ellioth/.local/share/nvim/notebook/session-848af166ca24/3d199ba17c56-1.png)
<!-- /notebook-output -->
<!-- notebook-stdout -->
![answer]
```text
persistant?
```
<!-- /notebook-stdout -->




```mermaid
flowchart LR
    subgraph Public["Public network"]
        C["Client browser"]
    end
    subgraph Trusted["Trusted network: default-deny, allowlisted peers only"]
        B["Backend"]
        V["VaultService"]
        CS["CryptoService"]
        VDB[("Vault DB<br/>ciphertext + wrapped DEK")]
        BDB[("Backend DB<br/>users, case handles,<br/>derived values")]
    end

    BID["BankID"]
    BANK["Partner bank<br/>credit lookup"]
    EMP["Employee app"]

    C -- "HTTPS" --> B
    C -- "HTTPS + upload token" --> V
    C -- "authenticate" --> BID
    B <-- "mTLS" --> V
    B -- "issue token<br/>refresh access token" --> CS
    V -- "verify issued token, wrap,<br/>unwrap, open handle<br/>refresh access token" --> CS
    V --> VDB
    B --> BDB
    V -- "egress allowlist:<br/>this endpoint only" --> BANK
    EMP -- "authorised review" --> V
```



```python

hello = "Love clara very much"
print(hello)

```
<!-- notebook-status: running... -->
<!-- notebook-stdout -->
![answer]
```text
Love clara very much
```
<!-- /notebook-stdout -->

This is a program that prints out claras name, not using any math.


```python
import math
print(hello), print(f'e = {math.exp(1)}')
```
<!-- notebook-status: queued -->
<!-- notebook-stdout -->
![answer]
```text
Love clara very much
e = 2.718281828459045
```
<!-- /notebook-stdout -->
























